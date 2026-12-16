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
  MemberScopeRow,
  ScopeRow,
  UserRow,
  WorkspaceMode,
  WorkspaceRow,
} from '@livesearch-bridge/storage';
import type { KeyRing } from './keyring.ts';
import { open, SealError } from './seal.ts';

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
  /**
   * The user's own personal scopes offered here (ADR-0018), by name: only in a stored workspace that allows them, and
   * never one named like a workspace scope the user has. Grant narrowing of scopes does not apply to them.
   */
  readonly personalScopes: readonly MemberScopeRow[];
  /** Names of personal scopes left out because a workspace scope of the same name is available to the user. */
  readonly skippedPersonal: readonly string[];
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
  let personalScopes: MemberScopeRow[] = [];
  let skippedPersonal: string[] = [];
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
    // Personal scopes (ADR-0018): added to what the grant leaves, never shadowing a workspace scope of the same name.
    if (workspace.memberScopes) {
      const taken = new Set(scopes.map((s) => s.scope.name));
      const own = rows.memberScopes
        .filter((m) => m.userId === user.id)
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      personalScopes = own.filter((m) => !taken.has(m.name));
      skippedPersonal = own.filter((m) => taken.has(m.name)).map((m) => m.name);
    }
    if (scopes.length === 0 && personalScopes.length === 0) return DENIED;
    const first = (scopes[0]?.scope.name ?? personalScopes[0]?.name) as string;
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
      personalScopes: Object.freeze(personalScopes),
      skippedPersonal: Object.freeze(skippedPersonal),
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

/** A stored configuration as a validated core scope without key; throws `ScopeBuildError` (our own message). */
function rawFromConfig(name: string, stored: string): RawScope {
  let config: unknown;
  try {
    config = JSON.parse(stored);
  } catch {
    throw new ScopeBuildError(name, `The stored configuration of scope "${name}" is not valid JSON.`);
  }
  if (config === null || typeof config !== 'object' || Array.isArray(config)) {
    throw new ScopeBuildError(name, `The stored configuration of scope "${name}" is not an object.`);
  }
  const { apiKey: _k, credentialId: _c, ...rest } = config as Record<string, unknown>;
  const raw = { ...rest, name } as unknown as RawScope;
  if (raw.api !== 'optimizer' && raw.api !== 'catalog-service' && raw.api !== 'search') {
    throw new ScopeBuildError(name, `Scope "${name}" has an unknown API kind.`);
  }
  const problems = scopeProblems(raw);
  if (problems.length > 0) {
    throw new ScopeBuildError(name, `Scope "${name}" is invalid: ${problems.join('; ')}.`);
  }
  return raw;
}

/** The limiter and response-cache identity of a personal scope: distinct per scope, so users never share either. */
export const memberCredentialId = (id: string): string => `member:${id}`;
export const isMemberCredentialId = (credentialId: string): boolean => credentialId.startsWith('member:');

export interface BuildScopesOptions {
  /**
   * A personal scope that cannot be built (a broken configuration, a key the ring cannot open) is left out of the
   * set and reported here with our own reason code: it is the member's own, so it must not take the workspace down.
   */
  readonly onSkippedPersonal?: (name: string, reason: 'invalid' | 'key') => void;
}

/**
 * Core scopes for a stored workspace: the stored configuration, validated with core's rules, plus the opened key.
 * `credentialId` is the credential row id (limiter scoping), or `scope:{id}` for a scope without a credential. A
 * personal scope (ADR-0018) is `member:{id}`, so its limiter, rate-limit key and cache entries are its own.
 */
export async function buildScopes(
  access: EffectiveAccess,
  ring: KeyRing,
  options: BuildScopesOptions = {},
): Promise<ScopeSet> {
  if (access.mode !== 'stored' || (access.scopes.length === 0 && access.personalScopes.length === 0)) {
    throw new ScopeBuildError('', 'This workspace has no stored scopes.');
  }
  const built: StoreScope[] = [];
  for (const { scope: row, credential } of access.scopes) {
    const raw = rawFromConfig(row.name, row.config);
    if (raw.api === 'optimizer') {
      built.push({ ...raw, credentialId: `scope:${row.id}` } as StoreScope);
    } else if (credential === undefined) {
    } else {
      const apiKey = await open(ring, 'storefront-key', credential.id, credential.sealed);
      built.push({ ...raw, apiKey, credentialId: credential.id } as CommerceScope);
    }
  }
  for (const row of access.personalScopes) {
    let raw: RawScope;
    try {
      raw = rawFromConfig(row.name, row.config);
    } catch (error) {
      if (!(error instanceof ScopeBuildError)) throw error;
      options.onSkippedPersonal?.(row.name, 'invalid');
      continue;
    }
    // A personal scope always has a key; a Commerce Optimizer scope needs none, so it is not a personal scope.
    if (raw.api === 'optimizer') {
      options.onSkippedPersonal?.(row.name, 'invalid');
      continue;
    }
    try {
      const apiKey = await open(ring, 'member-scope', row.id, row.sealed);
      built.push({ ...raw, apiKey, credentialId: memberCredentialId(row.id) } as CommerceScope);
    } catch (error) {
      if (!(error instanceof SealError)) throw error;
      options.onSkippedPersonal?.(row.name, 'key');
    }
  }
  if (built.length === 0) throw new ScopeBuildError('', 'This workspace has no usable scopes.');
  return new ScopeSet(
    built,
    built.some((s) => s.name === access.defaultScope) ? (access.defaultScope ?? undefined) : undefined,
  );
}
