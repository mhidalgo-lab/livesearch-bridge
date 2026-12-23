// SPDX-License-Identifier: Apache-2.0
// The access resolver (ADR-0014): a pure function of the rows one storage round trip returned.
import {
  type AdminCredential,
  type AdminScope,
  adminProblems,
  type CommerceScope,
  type RawScope,
  ScopeSet,
  type StoreScope,
  scopeProblems,
  TOOL_GROUPS,
  type ToolDefinition,
  ToolRegistry,
  writeKey,
} from '@livesearch-bridge/core';
import type {
  AccessRows,
  CredentialRow,
  MemberScopeRow,
  ScopeRow,
  UserRow,
  WorkspaceMode,
  WorkspaceRow,
  WritePolicy,
} from '@livesearch-bridge/storage';
import { openAdminKeyPair } from './admin-key.ts';
import type { KeyRing } from './keyring.ts';
import { open, SealError } from './seal.ts';

export interface GrantedScope {
  readonly scope: ScopeRow;
  /** The scope's credential; undefined for scopes that need none. */
  readonly credential: CredentialRow | undefined;
  /** The scope's `admin-key-pair` credential (ADR-0020), if it has one. */
  readonly adminCredential?: CredentialRow | undefined;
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
  /**
   * Admin tools the groups include but that are not offered because no scope of this caller has an admin credential
   * (ADR-0020), sorted by name. Always empty in pass-through workspaces, which never offer admin tools.
   */
  readonly hiddenWithoutAdmin: readonly string[];
  readonly callBudget: number;
  readonly dailyQuota: number | null;
  /** The grant's own daily quota (ADR-0026), counted next to the workspace's; null = none. */
  readonly grantDailyQuota: number | null;
  /** The workspace's write policy (ADR-0021). */
  readonly writePolicy: WritePolicy;
  /**
   * The workspace allows writes and a scope this caller reaches has an admin credential and "allow writes". Whether
   * the caller has the `writes` group is `groups`.
   */
  readonly writesAvailable: boolean;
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
  /** The host has search quality monitors (ADR-0022): their tools are offered in stored workspaces. */
  readonly monitors?: boolean | undefined;
  /** Groups this credential never carries, whatever the grant says (`withheldGroups`, ADR-0021). */
  readonly withhold?: readonly string[] | undefined;
}

/** What a token issued by somebody else than its user or an owner, and any session made from it, goes without. */
export const UNTRUSTED_ISSUER_WITHHOLDS: readonly string[] = Object.freeze(['admin', 'writes']);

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

/** The group that decides who may read admin data (ADR-0020). */
export const ADMIN_GROUP = 'admin';

/** The group that decides who may propose and approve writes (ADR-0021). */
export const WRITES_GROUP = 'writes';

/**
 * The groups a grant leaves of a workspace's groups. A grant with `groups: null` means "every group of the workspace
 * except `admin` and `writes`": neither the admin group (the store's search configuration and analytics, read through a
 * credential that can write) nor the writes group is ever implied. Each is given only by naming it in the grant, which
 * only the owner may do (ADR-0020, ADR-0021). So enabling one on a workspace later never reaches the existing
 * all-groups grants.
 */
export function grantGroups(workspaceGroups: readonly string[], grant: readonly string[] | null): string[] {
  const servable = workspaceGroups.filter((g) => (TOOL_GROUPS as readonly string[]).includes(g));
  return grant === null
    ? servable.filter((g) => g !== ADMIN_GROUP && g !== WRITES_GROUP)
    : intersect(servable, grant);
}

/** True when this grant gives the admin group on this workspace: named in the grant, and the workspace has it. */
export const grantHasAdmin = (workspaceGroups: readonly string[], grant: readonly string[] | null): boolean =>
  grantGroups(workspaceGroups, grant).includes(ADMIN_GROUP);

function intersect(a: readonly string[], b: readonly string[] | null): string[] {
  if (b === null) return [...a];
  const set = new Set(b);
  return a.filter((x) => set.has(x));
}

function isOptimizerConfig(config: string): boolean {
  try {
    return (JSON.parse(config) as { api?: unknown } | null)?.api === 'optimizer';
  } catch {
    return false;
  }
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

  const groups = grantGroups(workspace.groups, grant.groups).filter(
    (g) => !(deps.withhold?.includes(g) ?? false),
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
  // Admin tools are offered only when a stored scope the caller reaches has an admin credential (ADR-0020). A
  // pass-through workspace has no stored scopes, and a personal scope (ADR-0018) never has one.
  const credentialKinds = new Map(rows.credentials.map((c) => [c.id, c.kind]));
  const wantedScopes = grant.scopes === null ? undefined : new Set(grant.scopes);
  const adminAvailable =
    workspace.mode === 'stored' &&
    rows.scopes.some(
      (s) =>
        (wantedScopes === undefined || wantedScopes.has(s.name)) &&
        s.adminCredentialId != null &&
        credentialKinds.get(s.adminCredentialId) === 'admin-key-pair' &&
        !isOptimizerConfig(s.config),
    );
  // Writes (ADR-0021): only a stored workspace whose policy is on, through a reachable scope with an admin credential
  // that an owner allows writes on. Pass-through and personal scopes never write.
  const writePolicy = workspace.writePolicy ?? 'off';
  const writesAvailable =
    workspace.mode === 'stored' &&
    writePolicy !== 'off' &&
    rows.scopes.some(
      (s) =>
        (wantedScopes === undefined || wantedScopes.has(s.name)) &&
        s.adminWrites === true &&
        s.adminCredentialId != null &&
        credentialKinds.get(s.adminCredentialId) === 'admin-key-pair' &&
        !isOptimizerConfig(s.config),
    );
  const selection = {
    groups,
    adminAvailable,
    writesAvailable,
    // Pass-through workspaces never have monitors (ADR-0022).
    monitorsAvailable: deps.monitors === true && workspace.mode === 'stored',
    ...(allowed ? { allowed } : {}),
  };
  const tools = registry.select({ ...selection, maxCost: budget });
  if (tools.length === 0) return DENIED;
  const hiddenByBudget = registry.hiddenByBudget({ ...selection, maxCost: budget }).map((t) => t.name);
  const hiddenWithoutAdmin = registry
    .hiddenWithoutAdmin({ ...selection, maxCost: budget })
    .map((t) => t.name);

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
        const adminCredential =
          scope.adminCredentialId == null ? undefined : credentials.get(scope.adminCredentialId);
        if (scope.credentialId === null) return [{ scope, credential: undefined, adminCredential }];
        const credential = credentials.get(scope.credentialId);
        return credential === undefined ? [] : [{ scope, credential, adminCredential }];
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
      hiddenWithoutAdmin: Object.freeze(hiddenWithoutAdmin),
      callBudget: budget,
      dailyQuota: workspace.dailyQuota,
      grantDailyQuota: grant.dailyQuota ?? null,
      writePolicy,
      writesAvailable,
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

/**
 * Where a write through this granted scope would land now (`writeKey`), without opening any key. `fallbackGateway` is
 * used when the scope has no admin key pair to take it from. Undefined when the stored configuration cannot be read.
 */
export function storedWriteKey(granted: GrantedScope, fallbackGateway: string): string | undefined {
  try {
    const raw = rawFromConfig(granted.scope.name, granted.scope.config);
    if (raw.api === 'optimizer') return undefined;
    const gateway = granted.adminCredential?.gateway ?? fallbackGateway;
    return writeKey({ ...raw, admin: { gateway } } as unknown as AdminScope);
  } catch (error) {
    if (error instanceof ScopeBuildError) return undefined;
    throw error;
  }
}

/** The admin credential of a stored scope, validated; undefined (and reported) when it cannot be used. */
async function adminFor(
  granted: GrantedScope,
  ring: KeyRing,
  options: BuildScopesOptions,
): Promise<AdminCredential | undefined> {
  const row = granted.scope;
  if (row.adminCredentialId == null) return undefined;
  const credential = granted.adminCredential;
  if (credential === undefined || credential.kind !== 'admin-key-pair' || credential.gateway == null) {
    options.onSkippedAdmin?.(row.name, 'invalid');
    return undefined;
  }
  let pair: Awaited<ReturnType<typeof openAdminKeyPair>>;
  try {
    pair = await openAdminKeyPair(ring, credential.id, credential.sealed);
  } catch (error) {
    if (!(error instanceof SealError)) throw error;
    options.onSkippedAdmin?.(row.name, 'key');
    return undefined;
  }
  const admin: AdminCredential = {
    apiKey: pair.apiKey,
    privateKey: pair.privateKey,
    gateway: credential.gateway,
    id: credential.id,
    ...(row.adminWrites === true ? { writes: true } : {}),
  };
  if (adminProblems(admin).length > 0) {
    options.onSkippedAdmin?.(row.name, 'invalid');
    return undefined;
  }
  return admin;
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
  /**
   * An admin credential that cannot be opened or is not a usable PKCS#8 RSA key is left off its scope (the scope's
   * storefront tools keep working) and reported here with our own reason code; `ScopeSet.hasAdmin()` then tells the
   * host whether admin tools can still be offered.
   */
  readonly onSkippedAdmin?: (name: string, reason: 'key' | 'invalid') => void;
}

/**
 * Core scopes for a stored workspace: the stored configuration, validated with core's rules, plus the opened key.
 * `credentialId` is the credential row id (limiter scoping), or `scope:{id}` for a scope without a credential. A
 * personal scope (ADR-0018) is `member:{id}`, so its limiter, rate-limit key and cache entries are its own.
 */
export async function buildScopes(
  access: Pick<EffectiveAccess, 'mode' | 'scopes' | 'personalScopes' | 'defaultScope'>,
  ring: KeyRing,
  options: BuildScopesOptions = {},
): Promise<ScopeSet> {
  if (access.mode !== 'stored' || (access.scopes.length === 0 && access.personalScopes.length === 0)) {
    throw new ScopeBuildError('', 'This workspace has no stored scopes.');
  }
  const built: StoreScope[] = [];
  for (const granted of access.scopes) {
    const { scope: row, credential } = granted;
    const raw = rawFromConfig(row.name, row.config);
    if (raw.api === 'optimizer') {
      built.push({ ...raw, credentialId: `scope:${row.id}` } as StoreScope);
    } else if (credential === undefined) {
    } else {
      const apiKey = await open(ring, 'storefront-key', credential.id, credential.sealed);
      const admin = await adminFor(granted, ring, options);
      built.push({
        ...raw,
        apiKey,
        credentialId: credential.id,
        ...(admin === undefined ? {} : { admin }),
      } as CommerceScope);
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
