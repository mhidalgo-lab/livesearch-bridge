// SPDX-License-Identifier: Apache-2.0
// The access resolver (ADR-0014): a pure function of the rows one storage round trip returned.
import {
  type CommerceScope,
  type RawScope,
  ScopeSet,
  type StoreScope,
  scopeProblems,
  TOOL_GROUPS,
  type ToolDefinition,
  ToolRegistry,
} from '@livesearch-bridge/core';
import type {
  AccessRows,
  CredentialRow,
  ScopeRow,
  UserRow,
  WorkspaceMode,
  WorkspaceRow,
} from '@livesearch-bridge/storage';
import type { KeyRing } from './keyring.ts';
import { open } from './seal.ts';

export interface GrantedScope {
  readonly scope: ScopeRow;
  /** The scope's credential; undefined for scopes that need none. */
  readonly credential: CredentialRow | undefined;
}

export interface EffectiveAccess {
  readonly user: UserRow;
  readonly workspace: WorkspaceRow;
  readonly grantId: string;
  readonly mode: WorkspaceMode;
  /** Granted scopes by name; empty for pass-through workspaces (scopes come with each request). */
  readonly scopes: readonly GrantedScope[];
  /** Default scope name; null for pass-through workspaces. */
  readonly defaultScope: string | null;
  readonly groups: readonly string[];
  /** The tools this caller is offered (final selection: groups, names, cost within budget). */
  readonly tools: readonly ToolDefinition[];
  readonly toolNames: readonly string[];
  /** Granted tools the effective call budget hides (declared cost above it), sorted by name. */
  readonly hiddenByBudget: readonly string[];
  readonly callBudget: number;
  readonly dailyQuota: number | null;
  readonly resolvedAt: number;
}

export type AccessResult = { readonly ok: true; readonly access: EffectiveAccess } | { readonly ok: false };

export interface AccessDeps {
  readonly now: number;
  readonly tools: readonly ToolDefinition[];
  /**
   * The server's hard per-call limit (ADR-0009). A host that also caps what one HTTP request may spend (Workers,
   * ADR-0016) passes the smaller of the two, so tools that could never finish are hidden, not offered.
   */
  readonly hardCallBudget: number;
}

const DENIED: AccessResult = Object.freeze({ ok: false as const });
const registries = new WeakMap<readonly ToolDefinition[], ToolRegistry>();

function registryFor(tools: readonly ToolDefinition[]): ToolRegistry {
  let registry = registries.get(tools);
  if (registry === undefined) {
    registry = new ToolRegistry();
    for (const tool of tools) registry.register(tool);
    registries.set(tools, registry);
  }
  return registry;
}

function intersect(a: readonly string[], b: readonly string[] | null): string[] {
  if (b === null) return [...a];
  const set = new Set(b);
  return a.filter((x) => set.has(x));
}

function byName(a: ScopeRow, b: ScopeRow): number {
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

/**
 * Workspace ∩ grant. Every failure is the same `{ ok: false }` (404 at the HTTP layer), so a caller cannot tell a
 * disabled workspace from a missing grant. A grant never widens the workspace; names in a grant that the workspace
 * lacks are dropped.
 */
export function resolveAccess(rows: AccessRows | undefined, deps: AccessDeps): AccessResult {
  if (rows === undefined) return DENIED;
  const { user, workspace, grant } = rows;
  if (user.disabledAt !== null || workspace.disabledAt !== null) return DENIED;
  if (grant.userId !== user.id || grant.workspaceId !== workspace.id) return DENIED;

  const groups = intersect(
    workspace.groups.filter((g) => (TOOL_GROUPS as readonly string[]).includes(g)),
    grant.groups,
  );
  if (groups.length === 0) return DENIED;

  const budget = Math.min(
    workspace.callBudget,
    grant.callBudget ?? Number.POSITIVE_INFINITY,
    deps.hardCallBudget,
  );
  if (!Number.isFinite(budget) || budget < 1) return DENIED;

  let allowed: string[] | undefined;
  if (workspace.tools !== null) allowed = intersect(workspace.tools, grant.tools);
  else if (grant.tools !== null) allowed = [...grant.tools];
  const registry = registryFor(deps.tools);
  const selection = { groups, ...(allowed ? { allowed } : {}) };
  const tools = registry.select({ ...selection, maxCost: budget });
  if (tools.length === 0) return DENIED;
  const hiddenByBudget = registry.hiddenByBudget({ ...selection, maxCost: budget }).map((t) => t.name);

  let scopes: GrantedScope[] = [];
  let defaultScope: string | null = null;
  if (workspace.mode === 'stored') {
    const credentials = new Map(rows.credentials.map((c) => [c.id, c]));
    const wanted = grant.scopes === null ? undefined : new Set(grant.scopes);
    scopes = [...rows.scopes]
      .sort(byName)
      .filter((s) => wanted === undefined || wanted.has(s.name))
      .flatMap((scope): GrantedScope[] => {
        if (scope.credentialId === null) return [{ scope, credential: undefined }];
        const credential = credentials.get(scope.credentialId);
        return credential === undefined ? [] : [{ scope, credential }];
      });
    if (scopes.length === 0) return DENIED;
    const first = (scopes[0] as GrantedScope).scope.name;
    defaultScope =
      workspace.defaultScope !== null && scopes.some((s) => s.scope.name === workspace.defaultScope)
        ? workspace.defaultScope
        : first;
  }

  return {
    ok: true,
    access: Object.freeze({
      user,
      workspace,
      grantId: grant.id,
      mode: workspace.mode,
      scopes: Object.freeze(scopes),
      defaultScope,
      groups: Object.freeze(groups),
      tools: Object.freeze(tools),
      toolNames: Object.freeze(tools.map((t) => t.name)),
      hiddenByBudget: Object.freeze(hiddenByBudget),
      callBudget: budget,
      dailyQuota: workspace.dailyQuota,
      resolvedAt: deps.now,
    }),
  };
}

export class ScopeBuildError extends Error {
  override readonly name = 'ScopeBuildError';
  /** Our own scope name, safe to show. */
  readonly scopeName: string;
  constructor(scopeName: string, message: string) {
    super(message);
    this.scopeName = scopeName;
  }
}

/**
 * Core scopes for a stored workspace: the stored configuration, validated with core's rules, plus the opened key.
 * `credentialId` is the credential row id (limiter scoping), or `scope:{id}` for a scope without a credential.
 */
export async function buildScopes(access: EffectiveAccess, ring: KeyRing): Promise<ScopeSet> {
  if (access.mode !== 'stored' || access.scopes.length === 0) {
    throw new ScopeBuildError('', 'This workspace has no stored scopes.');
  }
  const built: StoreScope[] = [];
  for (const { scope: row, credential } of access.scopes) {
    let config: unknown;
    try {
      config = JSON.parse(row.config);
    } catch {
      throw new ScopeBuildError(
        row.name,
        `The stored configuration of scope "${row.name}" is not valid JSON.`,
      );
    }
    if (config === null || typeof config !== 'object' || Array.isArray(config)) {
      throw new ScopeBuildError(
        row.name,
        `The stored configuration of scope "${row.name}" is not an object.`,
      );
    }
    const { apiKey: _k, credentialId: _c, ...rest } = config as Record<string, unknown>;
    const raw = { ...rest, name: row.name } as unknown as RawScope;
    if (raw.api !== 'optimizer' && raw.api !== 'catalog-service' && raw.api !== 'search') {
      throw new ScopeBuildError(row.name, `Scope "${row.name}" has an unknown API kind.`);
    }
    const problems = scopeProblems(raw);
    if (problems.length > 0) {
      throw new ScopeBuildError(row.name, `Scope "${row.name}" is invalid: ${problems.join('; ')}.`);
    }
    if (raw.api === 'optimizer') {
      built.push({ ...raw, credentialId: `scope:${row.id}` } as StoreScope);
    } else if (credential === undefined) {
    } else {
      const apiKey = await open(ring, 'storefront-key', credential.id, credential.sealed);
      built.push({ ...raw, apiKey, credentialId: credential.id } as CommerceScope);
    }
  }
  if (built.length === 0) throw new ScopeBuildError('', 'This workspace has no usable scopes.');
  return new ScopeSet(
    built,
    built.some((s) => s.name === access.defaultScope) ? (access.defaultScope ?? undefined) : undefined,
  );
}
