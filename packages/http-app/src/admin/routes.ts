// SPDX-License-Identifier: Apache-2.0
// The admin REST API (P3-09, ADR-0014, ADR-0015): `/admin/v1`. The route table below is the single source of both the
// Hono handlers and the OpenAPI document. `principal` and `requestId` are set by the middleware that mounts this app;
// authorization (roles) is decided here, per route, because it often depends on the target record.

import {
  type EffectiveAccess,
  generateToken,
  grantHasAdmin,
  isRecentAuth,
  issueSetupCode,
  type KeyRing,
  MAX_LIVE_TOKENS_PER_USER,
  memberCredentialId,
  open,
  openAdminKeyPair,
  resolveAccess,
  SealError,
  seal,
  sealAdminKeyPair,
  tokenExpiry,
  WRITES_GROUP,
} from '@livesearch-bridge/auth';
import {
  AdminKeyTooSmallError,
  type ChangeRecord,
  type Clock,
  ErrorCode,
  type FetchLike,
  HARD_LIMITS,
  importAdminPrivateKey,
  isLbError,
  type Logger,
  PEM_PROBLEM_TEXT,
  parsePkcs8Pem,
  type Random,
  type RawScope,
  Secret,
  statusAt,
  type Telemetry,
  type ToolDefinition,
  uuidV4,
} from '@livesearch-bridge/core';
import {
  type Audited,
  type CredentialRow,
  changeStore,
  type DeviceTokenRow,
  type GrantRow,
  type IdentityRow,
  type MemberScopeRow,
  type NewAuditRow,
  type OAuthClientListRow,
  type OAuthConnectionListRow,
  type Role,
  type ScopeRow,
  type SessionRow,
  type Storage,
  StorageConflictError,
  StorageGuardError,
  type UserRow,
  userPageKey,
  type WorkspaceRow,
} from '@livesearch-bridge/storage';
import { Hono } from 'hono';
import { z } from 'zod';
import type { ChangeRuntime } from '../approvals.ts';
import type { AppEnv, Principal } from '../env.ts';
import { internalCalls } from '../internal-calls.ts';
import { untrustedIssuer } from '../issuer.ts';
import type { RateLimiter } from '../ratelimit.ts';
import { BOOTSTRAP_ROUTE_DOC } from './bootstrap.ts';
import {
  type BlockedReason,
  type ChangeView,
  canSee,
  changeViews,
  isTokenSession,
  visibilityOf,
  writerAccess,
} from './changes.ts';
import {
  AdminCode,
  AdminError,
  conflict,
  forbidden,
  fromZod,
  invalid,
  notFound,
  rateLimited,
  toAdminError,
} from './errors.ts';
import { monitorRoutes } from './monitors.ts';
import { dcrEnabled, OAUTH_DCR_SETTING } from './oauth-settings.ts';
import { buildOpenApi, type RouteDoc } from './openapi.ts';
import { CLIENT_CURSOR_KEY, isPaged, pageArgs, pageEnvelope, USER_CURSOR_KEY } from './paging.ts';
import * as S from './schemas.ts';
import { checkedScope, configJson } from './scope-config.ts';
import {
  configExportBody,
  configImportBody,
  configImportResult,
  exportScopes,
  importScopes,
  scopesDocument,
} from './scope-transfer.ts';
import {
  type CheckResult,
  checkKey,
  type ProbeFn,
  validateAdminCredential,
  validateCredential,
} from './validate.ts';

export interface AdminDeps {
  readonly storage: Storage;
  readonly ring: KeyRing;
  /** For the credential check (the host passes its outbound fetch; tests a loopback one). */
  readonly fetch: FetchLike;
  readonly clock: Clock;
  readonly random: Random;
  readonly logger: Logger;
  /** Records the upstream requests of credential checks (ADR-0023). */
  readonly telemetry?: Telemetry;
  /** The tools the server offers: workspace and grant tool lists are validated against these names. */
  readonly tools: readonly ToolDefinition[];
  /** Replaces the Live Search probe of credential checks. */
  readonly probe?: ProbeFn;
  /**
   * The server's hard per-call limit, which narrows what `GET /me/grants` says a user is offered (default: the
   * built-in hard limit). Pass what the MCP routes pass to the access resolver.
   */
  readonly hardCallBudget?: number;
  /**
   * The server's rate limiter. When set, every probe of a personal scope is charged to `credential:member:{id}` and
   * `credential:user:{userId}`, like the same scope's tool calls (ADR-0018).
   */
  readonly rateLimiter?: RateLimiter;
  /** The loopback test endpoint (`LB_TEST_ENDPOINT`): key and scope checks go where MCP tool calls go. */
  readonly endpointOverride?: string;
  /**
   * The OAuth configuration (ADR-0019: `LB_OAUTH`, `LB_OAUTH_CLIENT_METADATA_HOSTS`), shown read-only by
   * `GET /oauth/settings`. Unset: OAuth is off.
   */
  readonly oauth?: { readonly enabled: boolean; readonly metadataHosts: 'any' | readonly string[] };
  /** Search quality monitors (ADR-0022): `LB_WEBHOOK_HOSTS`. Unset: no webhooks, and `me/grants` omits their tools. */
  readonly monitors?: { readonly webhookHosts: readonly string[] } | undefined;
}

/** A personal scope is checked at most this often: a check is one request to Live Search with the member's own key. */
const MEMBER_CHECK_MIN_INTERVAL_MS = 10_000;

/** An administrator's `POST /scopes/{id}/test` on one credential is spaced this far apart. */
const SCOPE_TEST_MIN_INTERVAL_MS = 2_000;

const MAX_BODY_CHARS = 64 * 1024;
const passThroughWritesText =
  'A pass-through workspace never writes: writes need the stored admin credential and a stored scope that allows them.';
const passThroughAdminText =
  'A pass-through workspace never serves the admin group: the admin credential is stored, and pass-through requests bring only a storefront key.';
const SECRET_FIELDS = ['apiKey', 'credentialId', 'key', 'secret', 'token', 'password'];

// ---- views (never `sealed`, never a token hash)
const userView = (u: UserRow): z.infer<typeof S.userView> => ({
  id: u.id,
  email: u.email,
  name: u.name,
  role: u.role,
  disabled: u.disabledAt !== null,
  disabledAt: u.disabledAt,
  createdAt: u.createdAt,
});
const tokenView = (t: DeviceTokenRow): z.infer<typeof S.tokenView> => ({
  id: t.id,
  userId: t.userId,
  name: t.name,
  scope: t.scope,
  prefix: t.prefix,
  createdAt: t.createdAt,
  expiresAt: t.expiresAt,
  lastUsedAt: t.lastUsedAt,
  revokedAt: t.revokedAt,
});
const credentialView = (c: CredentialRow): z.infer<typeof S.credentialView> => ({
  id: c.id,
  name: c.name,
  kind: c.kind,
  gateway: c.gateway ?? null,
  hint: c.hint,
  status: c.status,
  statusCode: c.statusCode,
  checkedAt: c.checkedAt,
  createdAt: c.createdAt,
  updatedAt: c.updatedAt,
});
function storedConfig(s: Pick<ScopeRow, 'config'>): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(s.config);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const { apiKey: _k, credentialId: _c, ...rest } = parsed as Record<string, unknown>;
      return rest;
    }
  } catch {
    // fall through: a damaged row is shown as an empty configuration
  }
  return {};
}
const scopeView = (s: ScopeRow): z.infer<typeof S.scopeView> => ({
  id: s.id,
  name: s.name,
  config: storedConfig(s),
  credentialId: s.credentialId,
  adminCredentialId: s.adminCredentialId ?? null,
  adminWrites: s.adminWrites === true && s.adminCredentialId != null,
  createdAt: s.createdAt,
  updatedAt: s.updatedAt,
});
const memberScopeView = (m: MemberScopeRow): z.infer<typeof S.memberScopeView> => ({
  id: m.id,
  userId: m.userId,
  name: m.name,
  config: storedConfig(m),
  hint: m.hint,
  status: m.status,
  statusCode: m.statusCode,
  checkedAt: m.checkedAt,
  createdAt: m.createdAt,
  updatedAt: m.updatedAt,
});
const workspaceView = (w: WorkspaceRow, scopes: string[]): z.infer<typeof S.workspaceView> => ({
  id: w.id,
  name: w.name,
  mode: w.mode,
  groups: [...w.groups],
  tools: w.tools === null ? null : [...w.tools],
  callBudget: w.callBudget,
  dailyQuota: w.dailyQuota,
  defaultScope: w.defaultScope,
  memberScopes: w.memberScopes,
  writePolicy: w.writePolicy ?? 'off',
  disabled: w.disabledAt !== null,
  disabledAt: w.disabledAt,
  scopes,
  createdAt: w.createdAt,
  updatedAt: w.updatedAt,
});
const grantView = (g: GrantRow): z.infer<typeof S.grantView> => ({
  id: g.id,
  workspaceId: g.workspaceId,
  userId: g.userId,
  scopes: g.scopes === null ? null : [...g.scopes],
  groups: g.groups === null ? null : [...g.groups],
  tools: g.tools === null ? null : [...g.tools],
  callBudget: g.callBudget,
  dailyQuota: g.dailyQuota ?? null,
  createdAt: g.createdAt,
});

const sessionView = (s: SessionRow, current: boolean): z.infer<typeof S.sessionView> => ({
  id: s.id,
  userId: s.userId,
  provider: s.provider,
  createdAt: s.createdAt,
  lastSeenAt: s.lastSeenAt,
  authAt: s.authAt,
  expiresAt: s.expiresAt,
  current,
});
const identityView = (i: IdentityRow): z.infer<typeof S.identityView> => ({
  id: i.id,
  userId: i.userId,
  provider: i.provider,
  createdAt: i.createdAt,
});

const SESSION_PAGE_DEFAULT = 50;
const SESSION_PAGE_MAX = 100;
const encodeSessionCursor = (s: Pick<SessionRow, 'createdAt' | 'id'>): string =>
  btoa(`${s.createdAt}:${s.id}`).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
function decodeSessionCursor(cursor: string): { createdAt: number; id: string } {
  const bad = invalid('The cursor is not valid.');
  if (!/^[A-Za-z0-9_-]{1,200}$/.test(cursor)) throw bad;
  let text: string;
  try {
    text = atob(cursor.replaceAll('-', '+').replaceAll('_', '/'));
  } catch {
    throw bad;
  }
  const m = /^(\d{1,16}):([A-Za-z0-9_.:-]{1,64})$/.exec(text);
  if (m === null) throw bad;
  return { createdAt: Number(m[1]), id: m[2] as string };
}

// ---- roles
const isAdmin = (role: Role): boolean => role === 'owner' || role === 'admin';
function requireAdmin(p: Principal): void {
  if (!isAdmin(p.user.role)) throw forbidden('This needs the owner or admin role.');
}
function requireOwner(p: Principal): void {
  if (p.user.role !== 'owner') throw forbidden('This needs the owner role.');
}
/**
 * Who sees admin data is decided by the owner alone (ADR-0020): the admin group reads the store's search
 * configuration and analytics through a key pair that can also change the store. An administrator may do everything
 * else, but not widen or change that exposure; the message says which action and why.
 */
function requireOwnerForAdminData(p: Principal, action: string): void {
  if (p.user.role !== 'owner') {
    throw forbidden(
      `This needs the owner role: ${action}. It decides who reads the store's admin data (search configuration and analytics) through a key pair that can change the store (ADR-0020).`,
    );
  }
}
/**
 * Who may change a store is decided by the owner alone (ADR-0021): the writes group, "allow writes" on a scope and the
 * write policy of a workspace.
 */
function requireOwnerForWrites(p: Principal, action: string): void {
  if (p.user.role !== 'owner') {
    throw forbidden(`This needs the owner role: ${action}. It decides who may change the store (ADR-0021).`);
  }
}
/**
 * Whoever has `writes` or `admin` named in a grant is managed by owners only (ADR-0021): an administrator who could give
 * them a credential would have what they have. The storage write repeats the condition, so a grant given meanwhile
 * cannot slip past; this answers with the reason.
 */
const managedByOwnersText =
  'This person has the writes or admin group in a grant: only an owner creates tokens for them, changes their email or role, unbinds their sign-ins or enables them again (ADR-0021).';
/** The same tool list, order and repeats aside. */
const sameList = (a: readonly string[] | null, b: readonly string[] | null): boolean =>
  a === null || b === null ? a === b : new Set(a).size === new Set(b).size && a.every((x) => b.includes(x));
/** A grant that names the writes group, whether or not the workspace has it now. */
const namesWrites = (groups: readonly string[] | null): boolean => groups?.includes(WRITES_GROUP) === true;
const sameAdminKeyText =
  'The admin API key is the same as the storefront API key of this scope. They are separate credentials: use the Services Connector key pair for admin (ADR-0020).';
/**
 * Owners manage anyone's tokens; admins those of members and their own. Members manage none through the API
 * (ADR-0014): an admin does it for them until the panel (phase 5).
 */
function mayManageTokens(p: Principal, target: Pick<UserRow, 'id' | 'role'>): boolean {
  if (p.user.role === 'owner') return true;
  if (target.id === p.user.id) return true;
  return p.user.role === 'admin' && target.role === 'member';
}

type AuditedFn = (name: string, target: string | null, extra?: Partial<NewAuditRow>) => Audited;

/** A storage change that must keep an owner: the guard runs in SQL, so a refusal is a 409. */
async function keepingOwner(change: () => Promise<void>): Promise<void> {
  try {
    await change();
  } catch (error) {
    if (error instanceof StorageGuardError) {
      throw conflict(
        'The last owner cannot be demoted, disabled or deleted, and a user whose role changed meanwhile is not changed. Make another user an owner first, or reload and try again.',
      );
    }
    throw error;
  }
}

const BLOCKED_TEXT: Record<BlockedReason, string> = {
  status: 'This change is not waiting for approval any more.',
  expired: 'This change expired before it was approved. Propose it again.',
  'second-person': 'This workspace needs a second person to approve a change.',
  access:
    'This change cannot be applied: you or the person who asked no longer have the access it needs. It can only be rejected.',
  session:
    'You signed in with a token, and a token is not proof that a person is here. Sign in another way to approve, or reject it.',
  'scope-moved':
    'The scope of this change points somewhere else now than when it was proposed. Reject it and propose it again.',
};

// ---- the route table
interface RouteCtx<P, Q, B> {
  readonly deps: AdminDeps;
  readonly storage: Storage;
  readonly principal: Principal;
  readonly requestId: string;
  readonly now: number;
  readonly params: P;
  readonly query: Q;
  readonly body: B;
  /** Set for the in-process calls of a panel session: applies an approved change. */
  readonly changeRuntime?: ChangeRuntime | undefined;
  /** Names of the fields the caller sent (never values), for the audit row. */
  readonly fields: readonly string[];
  /** An audit row for an admin change, for the storage method to write first in its batch. */
  audited(name: string, target: string | null, extra?: Partial<NewAuditRow>): Audited;
}

interface RouteDef<P, Q, B> extends RouteDoc {
  /** Needs an authentication in the last 10 minutes when the caller is a panel session (ADR-0017). */
  readonly recentAuth?: boolean | ((body: B) => boolean);
  readonly params?: z.ZodType<P>;
  readonly query?: z.ZodType<Q>;
  readonly body?: z.ZodType<B>;
  /** The body may be left out entirely. */
  readonly bodyOptional?: boolean;
  readonly handle: (rc: RouteCtx<P, Q, B>) => Promise<unknown>;
}

type AnyRoute = RouteDef<never, never, never>;

/** What a route file of its own (monitors.ts) builds its routes with. */
export interface RouteBuilder<R> {
  readonly route: <P = Record<string, never>, Q = Record<string, never>, B = undefined>(
    def: RouteDef<P, Q, B>,
  ) => R;
  readonly requireAdmin: (p: Principal) => void;
}
function route<P = Record<string, never>, Q = Record<string, never>, B = undefined>(
  def: RouteDef<P, Q, B>,
): AnyRoute {
  return def as unknown as AnyRoute;
}

const rejectSecretFields = (body: unknown): void => {
  const scan = (v: unknown, depth: number): void => {
    if (v === null || typeof v !== 'object' || Array.isArray(v) || depth > 3) return;
    for (const [k, inner] of Object.entries(v)) {
      if (depth > 0 && SECRET_FIELDS.includes(k)) {
        throw invalid(
          'A scope holds no key. Store the key as a credential and reference it with credentialId; never put it in a scope configuration.',
        );
      }
      if (k === 'config' || k === 'probe') scan(inner, depth + 1);
    }
  };
  scan(body, 0);
};

const fieldNames = (body: unknown): string[] =>
  body !== null && typeof body === 'object' && !Array.isArray(body)
    ? Object.keys(body)
        .filter((k) => /^[A-Za-z][A-Za-z0-9]{0,31}$/.test(k))
        .slice(0, 20)
    : [];

// ---- scope helpers
function scopeFromRow(row: ScopeRow): RawScope {
  const parsed = S.scopeConfig.safeParse(storedConfig(row));
  if (!parsed.success) throw conflict(`The stored configuration of scope "${row.name}" is not valid.`);
  return checkedScope(row.name, parsed.data);
}

const documents = new WeakMap<object, Record<string, unknown>>();

/** The OpenAPI document of the admin API. It depends on the route table only, so no storage or keys are needed. */
export function adminOpenApi(): Record<string, unknown> {
  const stub = {
    storage: {},
    ring: {},
    fetch: () => Promise.reject(new Error('not available')),
    clock: { now: () => 0 },
    random: { bytes: (n: number) => new Uint8Array(n) },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    tools: [],
  } as unknown as AdminDeps;
  return documents.get(adminRoutes(stub)) ?? {};
}

/** A session must have signed in in the last 10 minutes (a device token is never asked: holding it is the proof). */
function requireRecentSession(principal: Principal, now: number): void {
  if (principal.via === 'session' && !isRecentAuth(principal.session, now)) {
    throw new AdminError(
      403,
      AdminCode.ReauthRequired,
      'This needs a recent sign-in. Confirm it is you, then try again.',
    );
  }
}

export function adminRoutes(deps: AdminDeps): Hono<AppEnv> {
  const { storage, clock, random } = deps;
  const newId = (): string => uuidV4(random);
  const toolNames = new Set(deps.tools.map((t) => t.name));

  function checkTools(tools: readonly string[] | null | undefined, within?: readonly string[] | null): void {
    if (tools === null || tools === undefined) return;
    tools.forEach((t, i) => {
      if (!toolNames.has(t)) throw invalid(`tools[${i}] is not a tool this server offers.`);
      if (within != null && !within.includes(t)) {
        throw invalid(`tools[${i}] is not one of the tools of the workspace.`);
      }
    });
  }

  async function scopeIds(names: readonly string[]): Promise<string[]> {
    const all = await storage.listScopes();
    const byName = new Map(all.map((s) => [s.name, s.id]));
    return names.map((n, i) => {
      const id = byName.get(n);
      if (id === undefined) throw invalid(`scopes[${i}] is not a known scope.`);
      return id;
    });
  }
  async function scopeNamesOf(workspaceId: string): Promise<string[]> {
    const ids = new Set(await storage.workspaceScopeIds(workspaceId));
    return (await storage.listScopes()).filter((s) => ids.has(s.id)).map((s) => s.name);
  }
  async function workspaceOut(w: WorkspaceRow): Promise<z.infer<typeof S.workspaceView>> {
    return workspaceView(w, await scopeNamesOf(w.id));
  }

  async function loadUser(id: string): Promise<UserRow> {
    const u = await storage.getUser(id);
    if (u === undefined) throw notFound('user');
    return u;
  }
  async function loadCredential(id: string): Promise<CredentialRow> {
    const c = await storage.getCredential(id);
    if (c === undefined) throw notFound('credential');
    return c;
  }
  /** A storefront key; an admin key pair is managed through `/admin-credentials` (owner only) and never here. */
  async function loadStorefrontCredential(id: string): Promise<CredentialRow> {
    const c = await loadCredential(id);
    if (c.kind !== 'storefront-key') {
      throw invalid(
        'This credential is an admin key pair. Manage it through /admin-credentials (owner only).',
      );
    }
    return c;
  }
  async function loadAdminCredential(id: string): Promise<CredentialRow> {
    const c = await loadCredential(id);
    if (c.kind !== 'admin-key-pair') throw notFound('credential');
    return c;
  }
  /** The opened storefront key of a stored credential; undefined when this server's key ring cannot open it. */
  async function storefrontKeyOf(row: CredentialRow | undefined): Promise<Secret | undefined> {
    if (row === undefined || row.kind !== 'storefront-key') return undefined;
    try {
      return await open(deps.ring, 'storefront-key', row.id, row.sealed);
    } catch (error) {
      if (!(error instanceof SealError)) throw error;
      return undefined;
    }
  }
  /** The opened API key of a stored admin key pair; undefined when it cannot be opened. */
  async function adminApiKeyOf(row: CredentialRow | undefined): Promise<Secret | undefined> {
    if (row === undefined || row.kind !== 'admin-key-pair') return undefined;
    try {
      return (await openAdminKeyPair(deps.ring, row.id, row.sealed)).apiKey;
    } catch (error) {
      if (!(error instanceof SealError)) throw error;
      return undefined;
    }
  }
  /** Equal by fingerprint, so neither value is compared or kept in the clear. */
  async function sameKey(a: Secret | undefined, b: Secret | undefined): Promise<boolean> {
    return a !== undefined && b !== undefined && (await a.fingerprint()) === (await b.fingerprint());
  }
  async function loadWorkspace(id: string): Promise<WorkspaceRow> {
    const w = await storage.getWorkspace(id);
    if (w === undefined) throw notFound('workspace');
    return w;
  }

  const validateDeps = {
    storage,
    fetch: deps.fetch,
    clock,
    random,
    logger: deps.logger,
    ...(deps.telemetry === undefined ? {} : { telemetry: deps.telemetry }),
    ...(deps.probe === undefined ? {} : { probe: deps.probe }),
    ...(deps.endpointOverride === undefined ? {} : { endpointOverride: deps.endpointOverride }),
  };

  /** Where a credential check runs; undefined when there is nothing to check against. */
  async function probeScope(
    credentialId: string,
    target: z.infer<typeof S.probeTarget> | undefined,
  ): Promise<RawScope | undefined> {
    if (target?.config !== undefined) {
      if (target.config.api === 'optimizer') throw invalid('A Commerce Optimizer scope uses no key.');
      return checkedScope('inline', target.config);
    }
    if (target?.scope !== undefined) {
      const row = await storage.getScopeByName(target.scope);
      if (row === undefined) throw notFound('scope');
      const raw = scopeFromRow(row);
      if (raw.api === 'optimizer') throw invalid('A Commerce Optimizer scope uses no key.');
      return raw;
    }
    const users = (await storage.listScopes()).filter((s) => s.credentialId === credentialId);
    for (const row of users) {
      const raw = scopeFromRow(row);
      if (raw.api !== 'optimizer') return raw;
    }
    return undefined;
  }

  /** The audit row of a check: written with the status change, after the probe, recording its result. */
  const statusAudit =
    (audited: AuditedFn, id: string, name = 'credential.status') =>
    (result: CheckResult): Audited =>
      audited(name, id, {
        argNames: [],
        upstreamRequests: result.status === 'failed' && result.code === 'LB_INTERNAL' ? 0 : 1,
        durationMs: Math.max(0, clock.now() - result.checkedAt),
        outcome: result.code ?? 'ok',
      });

  /** Opens the stored key and checks it against `raw`; a key that cannot be opened is a failed credential. */
  async function checkStored(
    row: CredentialRow,
    raw: RawScope,
    audited: AuditedFn,
    name = 'credential.status',
    target = row.id,
  ): Promise<CheckResult> {
    let key: Secret;
    try {
      key = await open(deps.ring, 'storefront-key', row.id, row.sealed);
    } catch (error) {
      if (!(error instanceof SealError)) throw error;
      const result: CheckResult = {
        ok: false,
        status: 'failed',
        code: 'LB_INTERNAL',
        message:
          'The stored key cannot be opened with the configured master keys. Set the key again, or restore the master key that sealed it.',
        checkedAt: clock.now(),
        scope: raw.name,
      };
      await storage.setCredentialStatus(
        row.id,
        result.status,
        result.code,
        result.checkedAt,
        statusAudit(audited, target, name)(result),
      );
      return result;
    }
    return validateCredential(validateDeps, row.id, key, raw, statusAudit(audited, target, name));
  }

  const routes: AnyRoute[] = [];

  // ================= me
  routes.push(
    route({
      method: 'get',
      path: '/me',
      id: 'getMe',
      summary: 'The caller: user, current token or panel session, and the workspaces they hold a grant on',
      audience: 'any',
      access: 'any role (a device token must be an admin token)',
      status: 200,
      response: S.meView,
      async handle({ principal, storage: st, now }) {
        const grants = await st.listGrants({ userId: principal.user.id });
        const workspaces = await st.listWorkspaces();
        const names = grants
          .map((g) => workspaces.find((w) => w.id === g.workspaceId)?.name)
          .filter((n): n is string => n !== undefined)
          .sort();
        return {
          user: userView(principal.user),
          token:
            principal.via === 'token'
              ? {
                  id: principal.token.id,
                  prefix: principal.token.prefix,
                  name: principal.token.name,
                  scope: principal.token.scope,
                  expiresAt: principal.token.expiresAt,
                }
              : null,
          session:
            principal.via === 'session'
              ? {
                  id: principal.session.id,
                  provider: principal.session.provider,
                  createdAt: principal.session.createdAt,
                  authAt: principal.session.authAt,
                  expiresAt: principal.session.expiresAt,
                  recentAuth: isRecentAuth(principal.session, now),
                }
              : null,
          workspaces: names,
        };
      },
    }),
  );

  // ================= users
  routes.push(
    route({
      method: 'get',
      path: '/users',
      id: 'listUsers',
      summary: 'List users',
      description: 'With `limit` or `cursor`: one page ordered by creation time, then id.',
      access: 'owner or admin',
      status: 200,
      query: S.listQuery,
      response: S.listOf(S.userView),
      async handle({ principal, query, storage: st }) {
        requireAdmin(principal);
        if (isPaged(query)) {
          return pageEnvelope(
            await st.listUsersPage(pageArgs(query, USER_CURSOR_KEY)),
            query,
            userPageKey,
            userView,
            USER_CURSOR_KEY,
          );
        }
        return { items: (await st.listUsers()).map(userView) };
      },
    }),
    route({
      method: 'post',
      path: '/users',
      id: 'createUser',
      reauth: 'conditional',
      recentAuth: (b) => b.role !== 'member' || (b.email !== undefined && b.email !== null),
      summary: 'Create a user',
      description: 'Creating an owner or admin needs the owner role.',
      access: 'owner or admin (owner for owner and admin users)',
      status: 201,
      body: S.userCreate,
      response: S.userView,
      async handle({ principal, body, now, audited, storage: st }) {
        requireAdmin(principal);
        if (body.role !== 'member') requireOwner(principal);
        const row: UserRow = {
          id: newId(),
          email: body.email ?? null,
          name: body.name,
          role: body.role,
          disabledAt: null,
          createdAt: now,
        };
        await st.createUser(row, audited('user.create', row.id));
        return userView(row);
      },
    }),
    route({
      method: 'get',
      path: '/users/:id',
      id: 'getUser',
      summary: 'Read a user',
      access: 'owner or admin',
      status: 200,
      params: S.idParams,
      response: S.userView,
      async handle({ principal, params }) {
        requireAdmin(principal);
        return userView(await loadUser(params.id));
      },
    }),
    route({
      method: 'patch',
      path: '/users/:id',
      id: 'updateUser',
      reauth: 'conditional',
      // A change of email is checked in the handler: the panel form always sends the current email, and only a
      // changed one mints or moves an identity.
      recentAuth: (b) => b.role !== undefined || b.disabled === true,
      summary: 'Change a user: name, email, role, disabled',
      description:
        'Changing, disabling or enabling an owner or admin, or promoting to either role, needs the owner role. The last enabled owner cannot be demoted or disabled.',
      access: 'owner or admin (owner for owner and admin users)',
      status: 200,
      params: S.idParams,
      body: S.userPatch,
      response: S.userView,
      async handle({ principal, params, body, now, audited, storage: st }) {
        requireAdmin(principal);
        const target = await loadUser(params.id);
        const privileged = target.role !== 'member' || (body.role !== undefined && body.role !== 'member');
        if (privileged) requireOwner(principal);
        const owner = principal.user.role === 'owner';
        const email = body.email !== undefined && body.email !== target.email ? body.email : undefined;
        const role = body.role !== undefined && body.role !== target.role ? body.role : undefined;
        const enables = body.disabled === false && target.disabledAt !== null;
        const unmanaged = !owner && (email !== undefined || role !== undefined || enables);
        if (unmanaged && (await st.holdsManagedGrant(target.id))) throw forbidden(managedByOwnersText);
        if (body.email !== undefined && body.email !== target.email) requireRecentSession(principal, now);
        const removesOwner = (body.role !== undefined && body.role !== 'owner') || body.disabled === true;
        const patch: Parameters<Storage['updateUser']>[1] = {
          ...(body.name === undefined ? {} : { name: body.name }),
          // Only an owner resends unchanged values: what is not written cannot undo a concurrent change.
          ...(body.email === undefined || (!owner && email === undefined) ? {} : { email: body.email }),
          ...(body.role === undefined || (!owner && role === undefined) ? {} : { role: body.role }),
          ...(body.disabled === undefined || (!owner && body.disabled === false && !enables)
            ? {}
            : { disabledAt: body.disabled ? (target.disabledAt ?? now) : null }),
        };
        try {
          await keepingOwner(() =>
            st.updateUser(target.id, patch, audited('user.update', target.id), {
              keepOwner: removesOwner,
              // The authorization above looked at this role: a concurrent promotion must not slip past it.
              expectRole: target.role,
              unmanaged,
            }),
          );
        } catch (error) {
          if (unmanaged && (await st.holdsManagedGrant(target.id))) throw forbidden(managedByOwnersText);
          throw error;
        }
        return userView(await loadUser(target.id));
      },
    }),
    route({
      method: 'delete',
      path: '/users/:id',
      id: 'deleteUser',
      reauth: true,
      recentAuth: true,
      summary: 'Delete a user with their tokens and grants',
      access: 'owner or admin (owner for owner and admin users)',
      status: 204,
      params: S.idParams,
      async handle({ principal, params, audited, storage: st }) {
        requireAdmin(principal);
        const target = await loadUser(params.id);
        if (target.role !== 'member') requireOwner(principal);
        await keepingOwner(() =>
          st.deleteUser(target.id, audited('user.delete', target.id), { keepOwner: true }),
        );
        return undefined;
      },
    }),
  );

  // ================= tokens
  async function tokenTarget(p: Principal, userId: string): Promise<UserRow> {
    requireAdmin(p);
    const target = await loadUser(userId);
    if (!mayManageTokens(p, target))
      throw forbidden('Only an owner manages the tokens of owners and admins.');
    return target;
  }
  routes.push(
    route({
      method: 'get',
      path: '/users/:id/tokens',
      id: 'listTokens',
      summary: "List a user's device tokens (prefix, name and dates; never the token)",
      access: 'owner or admin',
      status: 200,
      params: S.idParams,
      response: z.object({ items: z.array(S.tokenView) }),
      async handle({ principal, params, storage: st }) {
        const target = await tokenTarget(principal, params.id);
        return { items: (await st.listTokens(target.id)).map(tokenView) };
      },
    }),
    route({
      method: 'post',
      path: '/users/:id/tokens',
      id: 'createToken',
      reauth: true,
      recentAuth: true,
      summary: 'Create a device token',
      description:
        'The token is in the response once and cannot be read again. At most 20 live tokens per user. `scope` is `mcp` (default; for agent configurations, reaches `/mcp/*` only) or `admin` (reaches `/admin/*` only, and only for owners and admins). Members get `mcp` tokens, minted by an admin.',
      access: 'owner or admin',
      status: 201,
      params: S.idParams,
      body: S.tokenCreate,
      response: S.tokenCreated,
      async handle({ principal, params, body, now, audited, storage: st }) {
        const target = await tokenTarget(principal, params.id);
        if (target.disabledAt !== null) throw conflict('A disabled user cannot hold new tokens.');
        const unmanaged = principal.user.role !== 'owner' && target.id !== principal.user.id;
        if (unmanaged && (await st.holdsManagedGrant(target.id))) throw forbidden(managedByOwnersText);
        // Recorded so that a token made before the person gets `writes` or `admin` never carries them (ADR-0021).
        // What an owner issues is as good as the person's own, and stays so when that owner leaves.
        const issuedBy =
          (await untrustedIssuer(st, principal)) ??
          (principal.user.role === 'owner' ? target.id : principal.user.id);
        if (body.scope === 'admin' && !isAdmin(target.role)) {
          throw invalid('An admin token can only be created for an owner or admin.');
        }
        if ((await st.countLiveTokens(target.id, now)) >= MAX_LIVE_TOKENS_PER_USER) {
          throw conflict(`A user holds at most ${MAX_LIVE_TOKENS_PER_USER} live tokens. Revoke one first.`);
        }
        // The prefix is 40 random bits and unique: on the (rare) collision, draw again before giving up.
        for (let attempt = 1; ; attempt++) {
          const generated = await generateToken((n) => random.bytes(n));
          const row: DeviceTokenRow = {
            id: newId(),
            userId: target.id,
            name: body.name,
            scope: body.scope,
            prefix: generated.prefix,
            hash: generated.hash,
            createdAt: now,
            expiresAt: tokenExpiry(now, body.expiresInDays),
            lastUsedAt: null,
            revokedAt: null,
            issuedBy,
          };
          try {
            // The role and the cap are checked again inside the insert (no race with a promotion or a parallel create).
            await st.createToken(row, audited('token.create', row.id), {
              userRole: target.role,
              cap: MAX_LIVE_TOKENS_PER_USER,
              unmanaged,
            });
          } catch (error) {
            if (error instanceof StorageGuardError) {
              if (unmanaged && (await st.holdsManagedGrant(target.id))) throw forbidden(managedByOwnersText);
              throw conflict(
                'The token was not created: the live token limit was reached, or the role of this user changed meanwhile. Reload and try again.',
              );
            }
            if (error instanceof StorageConflictError && attempt < 3) continue;
            throw error;
          }
          return { ...tokenView(row), token: generated.token };
        }
      },
    }),
    route({
      method: 'delete',
      path: '/tokens/:id',
      id: 'revokeToken',
      summary: 'Revoke a device token',
      access: 'owner or admin',
      status: 204,
      params: S.idParams,
      async handle({ principal, params, now, audited, storage: st }) {
        requireAdmin(principal);
        const token = await st.getToken(params.id);
        if (token === undefined) throw notFound('token');
        await tokenTarget(principal, token.userId);
        await st.revokeToken(token.id, now, audited('token.revoke', token.id));
        return undefined;
      },
    }),
    route({
      method: 'post',
      path: '/users/:id/tokens/revoke-all',
      id: 'revokeAllTokens',
      summary: 'Revoke every live token of a user',
      access: 'owner or admin',
      status: 200,
      params: S.idParams,
      response: z.object({ revoked: z.number() }),
      async handle({ principal, params, now, audited, storage: st }) {
        const target = await tokenTarget(principal, params.id);
        const revoked = await st.revokeAllTokens(target.id, now, audited('token.revoke-all', target.id));
        return { revoked };
      },
    }),
    route({
      method: 'get',
      path: '/tokens',
      id: 'listAllTokens',
      summary:
        'List device tokens of all users, optionally of one user, as pages (prefix, name and dates; never the token)',
      description:
        'Always a page (default 50, at most 200) ordered by id, each token with its user name and role. Owners see every token; admins those of members and their own.',
      access: 'owner or admin',
      status: 200,
      query: S.tokenListQuery,
      response: S.listOf(S.tokenListView),
      async handle({ principal, query, storage: st }) {
        requireAdmin(principal);
        const filter = {
          ...(query.userId === undefined ? {} : { userId: query.userId }),
          ...(principal.user.role === 'owner' ? {} : { memberOrSelf: principal.user.id }),
        };
        return pageEnvelope(
          await st.listTokensPage(filter, pageArgs(query)),
          query,
          (t) => t.id,
          (t) => ({ ...tokenView(t), userName: t.userName, userRole: t.userRole }),
        );
      },
    }),
  );

  // ================= credentials
  routes.push(
    route({
      method: 'get',
      path: '/credentials',
      id: 'listCredentials',
      summary: 'List credentials (name, hint and last check; never the key)',
      description: 'With `limit` or `cursor`: one page ordered by name.',
      access: 'owner or admin',
      status: 200,
      query: S.listQuery,
      response: S.listOf(S.credentialView),
      async handle({ principal, query, storage: st }) {
        requireAdmin(principal);
        if (isPaged(query)) {
          return pageEnvelope(
            await st.listCredentialsPage(pageArgs(query)),
            query,
            (c) => c.name,
            credentialView,
          );
        }
        return { items: (await st.listCredentials()).map(credentialView) };
      },
    }),
    route({
      method: 'post',
      path: '/credentials',
      id: 'createCredential',
      reauth: true,
      recentAuth: true,
      summary: 'Store a storefront key, sealed, and check it',
      description:
        'The key travels in the body only. It is checked with one minimal search against `probe.scope` (an existing scope), `probe.config` (a scope configuration, not stored) or, when neither is given, left unchecked until a scope uses it. A failed check still saves the credential, with status `failed`.',
      access: 'owner or admin',
      status: 201,
      body: S.credentialCreate,
      response: S.credentialWithCheck,
      async handle({ principal, body, now, audited, storage: st }) {
        requireAdmin(principal);
        if ((await st.getCredentialByName(body.name)) !== undefined) {
          throw conflict('A credential with this name exists.');
        }
        const key = new Secret(body.key);
        const id = newId();
        const row: CredentialRow = {
          id,
          name: body.name,
          kind: 'storefront-key',
          sealed: await seal(deps.ring, 'storefront-key', id, body.key),
          hint: key.hint(),
          status: 'unknown',
          statusCode: null,
          checkedAt: null,
          createdAt: now,
          updatedAt: now,
        };
        const target = await probeScope(id, body.probe);
        await st.createCredential(row, audited('credential.create', id));
        const check =
          target === undefined
            ? null
            : await validateCredential(validateDeps, id, key, target, statusAudit(audited, id));
        return { ...credentialView(await loadCredential(id)), check };
      },
    }),
    route({
      method: 'get',
      path: '/credentials/:id',
      id: 'getCredential',
      summary: 'Read a credential (never the key)',
      access: 'owner or admin',
      status: 200,
      params: S.idParams,
      response: S.credentialView,
      async handle({ principal, params }) {
        requireAdmin(principal);
        return credentialView(await loadCredential(params.id));
      },
    }),
    route({
      method: 'put',
      path: '/credentials/:id/key',
      id: 'setCredentialKey',
      reauth: true,
      recentAuth: true,
      summary: 'Replace the key of a credential, and check it',
      access: 'owner or admin',
      status: 200,
      params: S.idParams,
      body: S.credentialKeyBody,
      response: S.credentialWithCheck,
      async handle({ principal, params, body, now, audited, storage: st }) {
        requireAdmin(principal);
        const row = await loadStorefrontCredential(params.id);
        const key = new Secret(body.key);
        // A scope that also holds an admin key pair must not end up with the same key in both roles.
        for (const scope of (await st.listScopes()).filter(
          (x) => x.credentialId === row.id && x.adminCredentialId != null,
        )) {
          if (
            await sameKey(key, await adminApiKeyOf(await st.getCredential(scope.adminCredentialId as string)))
          ) {
            throw invalid(sameAdminKeyText);
          }
        }
        const target = await probeScope(row.id, body.probe);
        await st.updateCredentialSecret(
          row.id,
          await seal(deps.ring, 'storefront-key', row.id, body.key),
          key.hint(),
          now,
          audited('credential.set-key', row.id),
        );
        const check =
          target === undefined
            ? null
            : await validateCredential(validateDeps, row.id, key, target, statusAudit(audited, row.id));
        return { ...credentialView(await loadCredential(row.id)), check };
      },
    }),
    route({
      method: 'post',
      path: '/credentials/:id/test',
      id: 'testCredential',
      summary: 'Check a stored key now with one minimal search (cost 1)',
      description:
        'Runs against `scope` (an existing scope), `config` (a scope configuration, not stored) or, with no body, the first scope that uses the credential. The answer is our own code and sentence, never the key or upstream text.',
      access: 'owner or admin',
      status: 200,
      params: S.idParams,
      body: S.credentialTestBody,
      bodyOptional: true,
      response: S.checkResult,
      async handle({ principal, params, body, audited }) {
        requireAdmin(principal);
        const row = await loadStorefrontCredential(params.id);
        const target = await probeScope(row.id, body);
        if (target === undefined) {
          throw invalid(
            'No scope uses this credential yet. Give the check a scope: `scope` (an existing scope name) or `config` (a scope configuration) in the body.',
          );
        }
        // The probe is a read; the status change and the audit row (which records its result) go in one batch.
        return checkStored(row, target, audited, 'credential.test');
      },
    }),
    route({
      method: 'delete',
      path: '/credentials/:id',
      id: 'deleteCredential',
      reauth: true,
      recentAuth: true,
      summary: 'Delete a credential no scope uses',
      access: 'owner or admin',
      status: 204,
      params: S.idParams,
      async handle({ principal, params, audited, storage: st }) {
        requireAdmin(principal);
        const row = await loadStorefrontCredential(params.id);
        if ((await st.listScopes()).some((s) => s.credentialId === row.id)) {
          throw conflict('A scope still uses this credential. Change or delete that scope first.');
        }
        await st.deleteCredential(row.id, audited('credential.delete', row.id));
        return undefined;
      },
    }),
  );

  // ================= admin key pairs (ADR-0020): owner only
  /** The private key must be a PKCS#8 RSA PEM this server can sign with; our own message, never the key. */
  async function requireUsableKeyPair(privateKey: string): Promise<void> {
    const pem = parsePkcs8Pem(privateKey);
    if (!pem.ok) throw invalid(`The private key was refused: ${PEM_PROBLEM_TEXT[pem.problem]}.`);
    try {
      await importAdminPrivateKey(pem.der);
    } catch (err) {
      if (err instanceof AdminKeyTooSmallError) throw invalid(`The private key was refused: ${err.message}.`);
      throw invalid(
        'The private key was refused: it is a PKCS#8 PEM, but not an RSA private key this server can sign with (RS256).',
      );
    }
  }

  /** The scope an admin check runs against: named, or the first scope this credential is attached to. */
  async function adminProbeScope(
    credentialId: string,
    target: z.infer<typeof S.adminProbeTarget> | undefined,
  ): Promise<RawScope | undefined> {
    const rows = await storage.listScopes();
    if (target !== undefined) {
      const row = rows.find((r) => r.name === target.scope);
      if (row === undefined) throw notFound('scope');
      const raw = scopeFromRow(row);
      if (raw.api === 'optimizer') throw invalid('A Commerce Optimizer scope has no admin API.');
      return raw;
    }
    for (const row of rows.filter((r) => r.adminCredentialId === credentialId)) {
      const raw = scopeFromRow(row);
      if (raw.api !== 'optimizer') return raw;
    }
    return undefined;
  }

  /** Opens the stored key pair and checks it against `raw`; a pair that cannot be opened is a failed credential. */
  async function checkAdminStored(
    row: CredentialRow,
    raw: RawScope,
    audited: AuditedFn,
    name = 'admin-credential.status',
  ): Promise<CheckResult> {
    let pair: Awaited<ReturnType<typeof openAdminKeyPair>>;
    try {
      pair = await openAdminKeyPair(deps.ring, row.id, row.sealed);
    } catch (error) {
      if (!(error instanceof SealError)) throw error;
      const result: CheckResult = {
        ok: false,
        status: 'failed',
        code: 'LB_INTERNAL',
        message:
          'The stored admin key pair cannot be opened with the configured master keys. Set the key pair again, or restore the master key that sealed it.',
        checkedAt: clock.now(),
        scope: raw.name,
      };
      await storage.setCredentialStatus(
        row.id,
        result.status,
        result.code,
        result.checkedAt,
        statusAudit(audited, row.id, name)(result),
      );
      return result;
    }
    return validateAdminCredential(
      validateDeps,
      row.id,
      { ...pair, gateway: row.gateway ?? 'production', id: row.id },
      raw,
      statusAudit(audited, row.id, name),
    );
  }

  routes.push(
    route({
      method: 'post',
      path: '/admin-credentials',
      id: 'createAdminCredential',
      reauth: true,
      recentAuth: true,
      summary: 'Store an admin key pair (API key and private key), sealed',
      description:
        'The admin read tools (ADR-0020) sign each request with this key pair. It can change every data space of its Commerce project, so only the owner may store one. Both secrets travel in the body only and are never returned: the answer shows name, kind, gateway, hint (last four characters of the API key) and status. The private key must be a PKCS#8 PEM (`openssl pkcs8 -topk8 -nocrypt` converts a PKCS#1 key). With `probe.scope` one signed read-only request checks the pair; a failed check still saves the credential, with status `failed`.',
      access: 'owner',
      status: 201,
      body: S.adminCredentialCreate,
      response: S.credentialWithCheck,
      async handle({ principal, body, now, audited, storage: st }) {
        requireOwner(principal);
        await requireUsableKeyPair(body.privateKey);
        if ((await st.getCredentialByName(body.name)) !== undefined) {
          throw conflict('A credential with this name exists.');
        }
        const id = newId();
        const row: CredentialRow = {
          id,
          name: body.name,
          kind: 'admin-key-pair',
          gateway: body.gateway,
          sealed: await sealAdminKeyPair(deps.ring, id, body),
          hint: new Secret(body.apiKey).hint(),
          status: 'unknown',
          statusCode: null,
          checkedAt: null,
          createdAt: now,
          updatedAt: now,
        };
        const target = await adminProbeScope(id, body.probe);
        await st.createCredential(row, audited('admin-credential.create', id));
        const check =
          target === undefined
            ? null
            : await validateAdminCredential(
                validateDeps,
                id,
                {
                  apiKey: new Secret(body.apiKey),
                  privateKey: new Secret(body.privateKey),
                  gateway: body.gateway,
                  id,
                },
                target,
                statusAudit(audited, id, 'admin-credential.status'),
              );
        return { ...credentialView(await loadCredential(id)), check };
      },
    }),
    route({
      method: 'put',
      path: '/admin-credentials/:id/key',
      id: 'setAdminCredentialKey',
      reauth: true,
      recentAuth: true,
      summary: 'Replace the key pair (and gateway) of an admin credential, and check it',
      access: 'owner',
      status: 200,
      params: S.idParams,
      body: S.adminCredentialKeyBody,
      response: S.credentialWithCheck,
      async handle({ principal, params, body, now, audited, storage: st }) {
        requireOwner(principal);
        const row = await loadAdminCredential(params.id);
        await requireUsableKeyPair(body.privateKey);
        const newKey = new Secret(body.apiKey);
        for (const scope of (await st.listScopes()).filter((x) => x.adminCredentialId === row.id)) {
          if (scope.credentialId === null) continue;
          if (await sameKey(newKey, await storefrontKeyOf(await st.getCredential(scope.credentialId)))) {
            throw invalid(sameAdminKeyText);
          }
        }
        const gateway = body.gateway ?? row.gateway ?? 'production';
        const target = await adminProbeScope(row.id, body.probe);
        await st.updateCredentialSecret(
          row.id,
          await sealAdminKeyPair(deps.ring, row.id, body),
          new Secret(body.apiKey).hint(),
          now,
          audited('admin-credential.set-key', row.id),
          gateway,
        );
        const check =
          target === undefined
            ? null
            : await validateAdminCredential(
                validateDeps,
                row.id,
                {
                  apiKey: new Secret(body.apiKey),
                  privateKey: new Secret(body.privateKey),
                  gateway,
                  id: row.id,
                },
                target,
                statusAudit(audited, row.id, 'admin-credential.status'),
              );
        return { ...credentialView(await loadCredential(row.id)), check };
      },
    }),
    route({
      method: 'post',
      path: '/admin-credentials/:id/test',
      id: 'testAdminCredential',
      reauth: false,
      summary: 'Check a stored admin key pair now with one signed read-only request (cost 1)',
      description:
        'Runs the `__typename` probe against `scope` (an existing scope) or, with no body, the first scope this credential is attached to. The answer is our own code and sentence, never a key or upstream text.',
      access: 'owner',
      status: 200,
      params: S.idParams,
      body: S.adminCredentialTestBody,
      bodyOptional: true,
      response: S.checkResult,
      async handle({ principal, params, body, audited, storage: st }) {
        requireOwner(principal);
        const row = await loadAdminCredential(params.id);
        const target = await adminProbeScope(row.id, body);
        if (target === undefined) {
          throw invalid(
            'No scope uses this admin credential yet. Give the check a scope: `scope` (an existing scope name) in the body.',
          );
        }
        // One signed request upstream per check: the slot is claimed atomically before it, like a scope test.
        if (!(await st.claimCheck('credential', row.id, clock.now(), SCOPE_TEST_MIN_INTERVAL_MS))) {
          throw conflict('This admin credential was checked a moment ago. Wait a few seconds.');
        }
        return checkAdminStored(row, target, audited, 'admin-credential.test');
      },
    }),
    route({
      method: 'delete',
      path: '/admin-credentials/:id',
      id: 'deleteAdminCredential',
      reauth: true,
      recentAuth: true,
      summary: 'Delete an admin credential no scope uses',
      access: 'owner',
      status: 204,
      params: S.idParams,
      async handle({ principal, params, audited, storage: st }) {
        requireOwner(principal);
        const row = await loadAdminCredential(params.id);
        if ((await st.listScopes()).some((s) => s.adminCredentialId === row.id)) {
          throw conflict('A scope still uses this admin credential. Detach it from that scope first.');
        }
        await st.deleteCredential(row.id, audited('admin-credential.delete', row.id));
        return undefined;
      },
    }),
  );

  // ================= scopes
  async function checkCredentialRef(raw: RawScope, credentialId: string | null | undefined): Promise<void> {
    if (credentialId === null || credentialId === undefined) {
      if (raw.api !== 'optimizer') {
        throw invalid(
          'This scope needs a credential: store its key as a credential and give its id as credentialId. Only a Commerce Optimizer scope has none.',
        );
      }
      return;
    }
    if (raw.api === 'optimizer')
      throw invalid('A Commerce Optimizer scope uses no key, so it takes no credential.');
    const credential = await storage.getCredential(credentialId);
    if (credential === undefined) throw invalid('credentialId is not a known credential.');
    if (credential.kind !== 'storefront-key') {
      throw invalid(
        'credentialId is an admin key pair, which is not a storefront key. Attach it with PUT /scopes/{id}/admin-credential (owner only).',
      );
    }
  }
  async function checkAfterSave(
    row: ScopeRow,
    raw: RawScope,
    audited: AuditedFn,
  ): Promise<CheckResult | null> {
    if (row.credentialId === null || raw.api === 'optimizer') return null;
    const cred = await storage.getCredential(row.credentialId);
    return cred === undefined ? null : checkStored(cred, raw, audited);
  }
  routes.push(
    route({
      method: 'get',
      path: '/scopes',
      id: 'listScopes',
      summary: 'List scopes',
      description: 'With `limit` or `cursor`: one page ordered by name.',
      access: 'owner or admin',
      status: 200,
      query: S.listQuery,
      response: S.listOf(S.scopeView),
      async handle({ principal, query, storage: st }) {
        requireAdmin(principal);
        if (isPaged(query)) {
          return pageEnvelope(await st.listScopesPage(pageArgs(query)), query, (x) => x.name, scopeView);
        }
        return { items: (await st.listScopes()).map(scopeView) };
      },
    }),
    route({
      method: 'post',
      path: '/scopes',
      id: 'createScope',
      summary: 'Create a scope',
      description:
        'The configuration follows the YAML scope rules (ADR-0011). It never holds a key: reference a credential with `credentialId`. When a credential is referenced, one check runs and its result is returned.',
      access: 'owner or admin',
      status: 201,
      body: S.scopeCreate,
      response: S.scopeWithCheck,
      async handle({ principal, body, now, audited, storage: st }) {
        requireAdmin(principal);
        const raw = checkedScope(body.name, body.config);
        await checkCredentialRef(raw, body.credentialId);
        const row: ScopeRow = {
          id: newId(),
          name: body.name,
          config: configJson(raw),
          credentialId: body.credentialId ?? null,
          createdAt: now,
          updatedAt: now,
        };
        await st.createScope(row, audited('scope.create', row.id));
        return { ...scopeView(row), check: await checkAfterSave(row, raw, audited) };
      },
    }),
    route({
      method: 'get',
      path: '/scopes/:id',
      id: 'getScope',
      summary: 'Read a scope',
      access: 'owner or admin',
      status: 200,
      params: S.idParams,
      response: S.scopeView,
      async handle({ principal, params, storage: st }) {
        requireAdmin(principal);
        const row = await st.getScope(params.id);
        if (row === undefined) throw notFound('scope');
        return scopeView(row);
      },
    }),
    route({
      method: 'patch',
      path: '/scopes/:id',
      id: 'updateScope',
      summary: 'Change the configuration or credential of a scope',
      description: 'The name cannot change. The configuration is replaced as a whole.',
      access: 'owner or admin',
      status: 200,
      params: S.idParams,
      body: S.scopePatch,
      response: S.scopeWithCheck,
      async handle({ principal, params, body, now, audited, storage: st }) {
        requireAdmin(principal);
        const current = await st.getScope(params.id);
        if (current === undefined) throw notFound('scope');
        const raw =
          body.config === undefined ? scopeFromRow(current) : checkedScope(current.name, body.config);
        if (current.adminCredentialId != null) {
          // The admin key pair reaches every data space of its project and the scope's environment id is what pins it
          // to one (ADR-0020), so changing the configuration of such a scope is the owner's.
          if (body.config !== undefined) requireOwner(principal);
          if (raw.api === 'optimizer') {
            throw invalid('A Commerce Optimizer scope has no admin API. Detach the admin credential first.');
          }
        }
        const changesWrites =
          body.adminWrites !== undefined && body.adminWrites !== (current.adminWrites === true);
        if (body.adminWrites !== undefined) {
          requireOwnerForWrites(principal, 'allow or forbid writes on a scope');
          if (changesWrites) requireRecentSession(principal, now);
          if (body.adminWrites && current.adminCredentialId == null) {
            throw invalid('Writes need an admin credential. Attach one to this scope first.');
          }
        }
        const credentialId = body.credentialId === undefined ? current.credentialId : body.credentialId;
        // A scope that allows writes is where approved changes go: repointing it needs a recent sign-in.
        if (
          current.adminWrites === true &&
          ((body.config !== undefined && configJson(raw) !== current.config) ||
            credentialId !== current.credentialId)
        ) {
          requireRecentSession(principal, now);
        }
        await checkCredentialRef(raw, credentialId);
        if (
          body.credentialId != null &&
          current.adminCredentialId != null &&
          (await sameKey(
            await storefrontKeyOf(await st.getCredential(body.credentialId)),
            await adminApiKeyOf(await st.getCredential(current.adminCredentialId)),
          ))
        ) {
          throw invalid(sameAdminKeyText);
        }
        const patch: Parameters<Storage['updateScope']>[1] = {
          ...(body.config === undefined ? {} : { config: configJson(raw) }),
          ...(body.credentialId === undefined ? {} : { credentialId: body.credentialId }),
          // Only a real change is written, so a form that resends the value cannot undo a concurrent one.
          ...(changesWrites ? { adminWrites: body.adminWrites === true } : {}),
        };
        try {
          await st.updateScope(current.id, patch, now, audited('scope.update', current.id), {
            // Who may make this change was decided on these.
            expect: {
              credentialId: current.credentialId,
              adminCredentialId: current.adminCredentialId ?? null,
              adminWrites: current.adminWrites === true,
            },
          });
        } catch (error) {
          if (error instanceof StorageGuardError) {
            throw conflict('This scope changed meanwhile. Reload and try again.');
          }
          throw error;
        }
        const next = (await st.getScope(current.id)) as ScopeRow;
        const touchesKey = body.config !== undefined || body.credentialId !== undefined;
        return { ...scopeView(next), check: touchesKey ? await checkAfterSave(next, raw, audited) : null };
      },
    }),
    route({
      method: 'post',
      path: '/scopes/:id/test',
      id: 'testScope',
      summary: 'Run the whoami probe against a scope now (cost 1)',
      description:
        'One minimal search with the scope and its stored key (a Commerce Optimizer scope has no key). The answer is our own code and sentence, never the key or upstream text. The result is also recorded on the scope credential and in the audit log.',
      access: 'owner or admin',
      status: 200,
      params: S.idParams,
      response: S.checkResult,
      async handle({ principal, params, audited, storage: st }) {
        requireAdmin(principal);
        const row = await st.getScope(params.id);
        if (row === undefined) throw notFound('scope');
        const raw = scopeFromRow(row);
        if (raw.api === 'optimizer') {
          const run = deps.probe ?? ((k: Secret, r: RawScope) => checkKey(validateDeps, k, r));
          const result = await run(new Secret(''), raw);
          await st.appendAudit(
            audited('scope.test', row.id, {
              argNames: [],
              upstreamRequests: result.code === 'LB_INTERNAL' ? 0 : 1,
              durationMs: Math.max(0, clock.now() - result.checkedAt),
              outcome: result.code ?? 'ok',
            }).audit,
          );
          return result;
        }
        if (row.credentialId === null) throw invalid('This scope has no credential to check.');
        // One probe at a time per credential: the slot is claimed atomically before the upstream call.
        if (!(await st.claimCheck('credential', row.credentialId, clock.now(), SCOPE_TEST_MIN_INTERVAL_MS))) {
          throw conflict('This scope was checked a moment ago. Wait a few seconds.');
        }
        return checkStored(await loadCredential(row.credentialId), raw, audited, 'scope.test', row.id);
      },
    }),
    route({
      method: 'delete',
      path: '/scopes/:id',
      id: 'deleteScope',
      summary: 'Delete a scope (it leaves its workspaces)',
      description: 'A scope that has an admin key pair attached can be deleted by the owner only (ADR-0020).',
      access: 'owner or admin',
      status: 204,
      params: S.idParams,
      async handle({ principal, params, audited, storage: st }) {
        requireAdmin(principal);
        const row = await st.getScope(params.id);
        if (row?.adminCredentialId != null) {
          requireOwnerForAdminData(principal, 'delete a scope that has an admin key pair attached');
        }
        await st.deleteScope(params.id, audited('scope.delete', params.id));
        return undefined;
      },
    }),
  );

  routes.push(
    route({
      method: 'put',
      path: '/scopes/:id/admin-credential',
      id: 'attachScopeAdminCredential',
      reauth: true,
      recentAuth: true,
      summary: 'Attach an admin key pair to a scope',
      description:
        'Only a catalog-service or search scope can have one, and only an `admin-key-pair` credential fits (a storefront key never does). Together with the `admin` group on a workspace, the scope then offers the admin read tools. Owner only.',
      access: 'owner',
      status: 200,
      params: S.idParams,
      body: S.scopeAdminBody,
      response: S.scopeView,
      async handle({ principal, params, body, now, audited, storage: st }) {
        requireOwner(principal);
        const row = await st.getScope(params.id);
        if (row === undefined) throw notFound('scope');
        if (scopeFromRow(row).api === 'optimizer') {
          throw invalid('A Commerce Optimizer scope has no admin API, so it takes no admin credential.');
        }
        const credential = await st.getCredential(body.credentialId);
        if (credential === undefined) throw invalid('credentialId is not a known credential.');
        if (credential.kind !== 'admin-key-pair') {
          throw invalid('credentialId is a storefront key. Only an admin key pair can be attached here.');
        }
        if (
          row.credentialId !== null &&
          (await sameKey(
            await storefrontKeyOf(await st.getCredential(row.credentialId)),
            await adminApiKeyOf(credential),
          ))
        ) {
          throw invalid(sameAdminKeyText);
        }
        await st.updateScope(
          row.id,
          { adminCredentialId: credential.id },
          now,
          audited('scope.admin-attach', row.id),
        );
        return scopeView((await st.getScope(row.id)) as ScopeRow);
      },
    }),
    route({
      method: 'delete',
      path: '/scopes/:id/admin-credential',
      id: 'detachScopeAdminCredential',
      reauth: true,
      recentAuth: true,
      summary: 'Detach the admin key pair from a scope',
      access: 'owner',
      status: 200,
      params: S.idParams,
      response: S.scopeView,
      async handle({ principal, params, now, audited, storage: st }) {
        requireOwner(principal);
        const row = await st.getScope(params.id);
        if (row === undefined) throw notFound('scope');
        await st.updateScope(row.id, { adminCredentialId: null }, now, audited('scope.admin-detach', row.id));
        return scopeView((await st.getScope(row.id)) as ScopeRow);
      },
    }),
  );

  // ================= config import and export (ADR-0026)
  routes.push(
    route({
      method: 'post',
      path: '/config/export',
      id: 'exportConfig',
      reauth: true,
      recentAuth: true,
      summary: 'Scopes and the names of their credentials, without any key',
      description:
        'The answer is a `livesearch-bridge-scopes` document. It never holds a key: keys leave only through the command line on the machine of the database, in an encrypted bundle (ADR-0026).',
      access: 'owner',
      status: 200,
      body: configExportBody,
      bodyOptional: true,
      response: scopesDocument,
      async handle({ principal, body, audited, storage: st }) {
        requireOwner(principal);
        const document = await exportScopes(st, body?.scopes === undefined ? {} : { names: body.scopes });
        await st.appendAudit(audited('config.export', null).audit);
        return document;
      },
    }),
    route({
      method: 'post',
      path: '/config/import',
      id: 'importConfig',
      reauth: true,
      recentAuth: true,
      summary: 'Create or replace scopes and their credentials from a document',
      description:
        'Everything is checked first and written in one batch, or nothing is. A scope or credential that already exists is refused unless `replace` is true. Admin key pairs are attached only with `withAdminKeys`, and an import never allows writes.',
      access: 'owner',
      status: 200,
      body: configImportBody,
      response: configImportResult,
      async handle({ principal, body, audited, storage: st }) {
        requireOwner(principal);
        return importScopes({ storage: st, ring: deps.ring, clock, random, audited }, body);
      },
    }),
  );

  // ================= workspaces
  routes.push(
    route({
      method: 'get',
      path: '/workspaces',
      id: 'listWorkspaces',
      summary: 'List workspaces',
      description:
        'With `limit` or `cursor`: one page ordered by name; the scope names of the page come from one extra query.',
      access: 'owner or admin',
      status: 200,
      query: S.listQuery,
      response: S.listOf(S.workspaceView),
      async handle({ principal, query, storage: st }) {
        requireAdmin(principal);
        if (isPaged(query)) {
          const result = await st.listWorkspacesPage(pageArgs(query));
          const first = result.items[0];
          const last = result.items[result.items.length - 1];
          const names =
            first === undefined || last === undefined
              ? {}
              : await st.workspaceScopeNamesBetween(first.name, last.name);
          return pageEnvelope(
            result,
            query,
            (w) => w.name,
            (w) => workspaceView(w, names[w.id] ?? []),
          );
        }
        // Two queries however many workspaces: the list, and every scope name of the name range in one join.
        const workspaces = await st.listWorkspaces();
        const first = workspaces[0];
        const last = workspaces[workspaces.length - 1];
        const names =
          first === undefined || last === undefined
            ? {}
            : await st.workspaceScopeNamesBetween(first.name, last.name);
        const items = workspaces.map((w) => workspaceView(w, names[w.id] ?? []));
        return { items };
      },
    }),
    route({
      method: 'post',
      path: '/workspaces',
      id: 'createWorkspace',
      summary: 'Create a workspace',
      description:
        'Groups are limited to the servable ones (`writes` is reserved). The `admin` group (ADR-0020) is opt-in, owner only, and not for pass-through workspaces. Tools must exist; the call budget cannot exceed the server hard limit. A `pass-through` workspace has no stored scopes.',
      access: 'owner or admin',
      status: 201,
      body: S.workspaceCreate,
      response: S.workspaceView,
      async handle({ principal, body, now, audited, storage: st }) {
        requireAdmin(principal);
        checkTools(body.tools);
        if (body.groups.includes('admin')) {
          requireOwner(principal);
          if (body.mode === 'pass-through') throw invalid(passThroughAdminText);
        }
        if (body.groups.includes('writes')) {
          requireOwnerForWrites(principal, 'create a workspace with the writes group');
          requireRecentSession(principal, now);
          if (body.mode === 'pass-through') throw invalid(passThroughWritesText);
        }
        if (body.mode === 'pass-through' && (body.scopes.length > 0 || body.defaultScope !== null)) {
          throw invalid('A pass-through workspace has no stored scopes and no default scope.');
        }
        if (body.defaultScope !== null && !body.scopes.includes(body.defaultScope)) {
          throw invalid('defaultScope must be one of the workspace scopes.');
        }
        if (body.mode === 'pass-through' && body.memberScopes) {
          throw invalid(
            'A pass-through workspace takes the key from each request, so it has no personal scopes.',
          );
        }
        const ids = await scopeIds(body.scopes);
        const row: WorkspaceRow = {
          id: newId(),
          name: body.name,
          mode: body.mode,
          groups: [...new Set(body.groups)],
          tools: body.tools === null ? null : [...new Set(body.tools)],
          callBudget: Math.min(body.callBudget, HARD_LIMITS.callBudget),
          dailyQuota: body.dailyQuota,
          defaultScope: body.defaultScope,
          memberScopes: body.memberScopes,
          writePolicy: 'off',
          disabledAt: null,
          createdAt: now,
          updatedAt: now,
        };
        await st.createWorkspace(row, ids, audited('workspace.create', row.id, { workspaceId: row.id }));
        return workspaceView(row, [...new Set(body.scopes)].sort());
      },
    }),
    route({
      method: 'get',
      path: '/workspaces/:id',
      id: 'getWorkspace',
      summary: 'Read a workspace',
      access: 'owner or admin',
      status: 200,
      params: S.idParams,
      response: S.workspaceView,
      async handle({ principal, params }) {
        requireAdmin(principal);
        return workspaceOut(await loadWorkspace(params.id));
      },
    }),
    route({
      method: 'patch',
      path: '/workspaces/:id',
      id: 'updateWorkspace',
      summary: 'Change a workspace',
      access: 'owner or admin',
      status: 200,
      params: S.idParams,
      body: S.workspacePatch,
      response: S.workspaceView,
      async handle({ principal, params, body, now, audited, storage: st }) {
        requireAdmin(principal);
        const w = await loadWorkspace(params.id);
        const scopes = await scopeNamesOf(w.id);
        checkTools(body.tools);
        const mode = body.mode ?? w.mode;
        const groups = body.groups ?? w.groups;
        if (groups.includes('admin')) {
          if (mode === 'pass-through') throw invalid(passThroughAdminText);
          if (!w.groups.includes('admin')) requireOwner(principal);
        }
        const currentPolicy = w.writePolicy ?? 'off';
        const writePolicy = body.writePolicy ?? currentPolicy;
        if (groups.includes('writes') && !w.groups.includes('writes')) {
          requireOwnerForWrites(principal, 'add the writes group to a workspace');
          requireRecentSession(principal, now);
        }
        if (body.writePolicy !== undefined) {
          requireOwnerForWrites(principal, 'set the write policy of a workspace');
          if (writePolicy !== currentPolicy) requireRecentSession(principal, now);
        }
        if (mode === 'pass-through' && (groups.includes('writes') || writePolicy !== 'off')) {
          throw invalid(passThroughWritesText);
        }
        const defaultScope = body.defaultScope === undefined ? w.defaultScope : body.defaultScope;
        if (mode === 'pass-through' && (scopes.length > 0 || defaultScope !== null)) {
          throw invalid(
            'A pass-through workspace has no stored scopes and no default scope. Remove them first.',
          );
        }
        if (defaultScope !== null && !scopes.includes(defaultScope)) {
          throw invalid('defaultScope must be one of the workspace scopes.');
        }
        if (mode === 'pass-through' && (body.memberScopes ?? w.memberScopes)) {
          throw invalid(
            'A pass-through workspace takes the key from each request, so it has no personal scopes. Turn memberScopes off first.',
          );
        }
        // On a workspace that may write, what is offered, whether it is served and where a call goes are the owner's.
        const mayWrite = w.groups.includes('writes') || currentPolicy !== 'off';
        const owner = principal.user.role === 'owner';
        const tools = body.tools !== undefined && !sameList(body.tools, w.tools) ? body.tools : undefined;
        const enables = body.disabled === false && w.disabledAt !== null;
        const repoints = body.defaultScope !== undefined && body.defaultScope !== w.defaultScope;
        const budget = body.callBudget !== undefined && body.callBudget !== w.callBudget;
        if (mayWrite && (tools !== undefined || enables || repoints || budget)) {
          requireOwnerForWrites(
            principal,
            'change the tools, the call budget or the default scope of a workspace that may write, or enable it again',
          );
        }
        const patch: Parameters<Storage['updateWorkspace']>[1] = {
          ...(body.mode === undefined ? {} : { mode: body.mode }),
          ...(body.groups === undefined ? {} : { groups: [...new Set(body.groups)] }),
          // Only an owner resends unchanged values: what is not written cannot undo a concurrent change.
          ...(body.tools === undefined || (!owner && tools === undefined)
            ? {}
            : { tools: body.tools === null ? null : [...new Set(body.tools)] }),
          ...(body.callBudget === undefined || (!owner && !budget) ? {} : { callBudget: body.callBudget }),
          ...(body.dailyQuota === undefined ? {} : { dailyQuota: body.dailyQuota }),
          ...(body.defaultScope === undefined || (!owner && !repoints)
            ? {}
            : { defaultScope: body.defaultScope }),
          ...(body.memberScopes === undefined ? {} : { memberScopes: body.memberScopes }),
          ...(writePolicy === currentPolicy ? {} : { writePolicy }),
          ...(body.disabled === undefined || (!owner && !body.disabled && !enables)
            ? {}
            : { disabledAt: body.disabled ? (w.disabledAt ?? now) : null }),
        };
        await st.updateWorkspace(w.id, patch, now, audited('workspace.update', w.id, { workspaceId: w.id }), {
          expect: { groups: w.groups, writePolicy: currentPolicy },
        });
        return workspaceOut(await loadWorkspace(w.id));
      },
    }),
    route({
      method: 'put',
      path: '/workspaces/:id/scopes',
      id: 'setWorkspaceScopes',
      summary: 'Replace the scopes of a workspace',
      description:
        'Owner only (403 for an administrator) when the workspace has the `admin` group or when a scope added or removed has an admin key pair attached (ADR-0020).',
      access: 'owner or admin',
      status: 200,
      params: S.idParams,
      body: S.workspaceScopesBody,
      response: S.workspaceView,
      async handle({ principal, params, body, now, audited, storage: st }) {
        requireAdmin(principal);
        const w = await loadWorkspace(params.id);
        if (w.mode !== 'stored') throw invalid('A pass-through workspace has no stored scopes.');
        if (w.defaultScope !== null && !body.scopes.includes(w.defaultScope)) {
          throw invalid(
            'The default scope of the workspace must stay one of its scopes. Change defaultScope first.',
          );
        }
        const ids = await scopeIds(body.scopes);
        // Which scopes a workspace holds decides which stores its admin group reads: the owner's call when the
        // workspace has the group, or when a scope added or removed carries an admin key pair.
        const before = new Set(await st.workspaceScopeIds(w.id));
        const after = new Set(ids);
        const changed = new Set([...before, ...after].filter((id) => before.has(id) !== after.has(id)));
        if (changed.size > 0) {
          const touchesAdminKey = (await st.listScopes()).some(
            (sc) => changed.has(sc.id) && sc.adminCredentialId != null,
          );
          if (w.groups.includes('admin') || touchesAdminKey) {
            requireOwnerForAdminData(
              principal,
              w.groups.includes('admin')
                ? 'change the scopes of a workspace that has the admin group'
                : 'add or remove a scope that has an admin key pair attached',
            );
          }
        }
        const writes = w.groups.includes('writes') || (w.writePolicy ?? 'off') !== 'off';
        if (changed.size > 0 && writes) {
          requireOwnerForWrites(principal, 'change the scopes of a workspace that may write');
          if ([...after].some((id) => !before.has(id))) requireRecentSession(principal, now);
        }
        await st.setWorkspaceScopes(
          w.id,
          ids,
          now,
          audited('workspace.set-scopes', w.id, { workspaceId: w.id }),
          { expect: { groups: w.groups, writePolicy: w.writePolicy ?? 'off' } },
        );
        return workspaceOut(await loadWorkspace(w.id));
      },
    }),
    route({
      method: 'delete',
      path: '/workspaces/:id',
      id: 'deleteWorkspace',
      reauth: true,
      recentAuth: true,
      summary: 'Delete a workspace with its grants',
      access: 'owner or admin',
      status: 204,
      params: S.idParams,
      async handle({ principal, params, audited, storage: st }) {
        requireAdmin(principal);
        const w = await loadWorkspace(params.id);
        const writePolicy = w.writePolicy ?? 'off';
        if (w.groups.includes('writes') || writePolicy !== 'off') {
          requireOwnerForWrites(principal, 'delete a workspace that may write');
        }
        await st.deleteWorkspace(
          params.id,
          audited('workspace.delete', params.id, { workspaceId: params.id }),
          { expect: { groups: w.groups, writePolicy } },
        );
        return undefined;
      },
    }),
  );

  // ================= grants
  async function checkNarrowing(
    w: WorkspaceRow,
    n: {
      scopes?: readonly string[] | null | undefined;
      groups?: readonly string[] | null | undefined;
      tools?: readonly string[] | null | undefined;
      callBudget?: number | null | undefined;
    },
  ): Promise<void> {
    if (n.scopes != null) {
      const have = await scopeNamesOf(w.id);
      n.scopes.forEach((s, i) => {
        if (!have.includes(s)) throw invalid(`scopes[${i}] is not a scope of the workspace.`);
      });
    }
    n.groups?.forEach((g, i) => {
      if (!w.groups.includes(g)) throw invalid(`groups[${i}] is not a group of the workspace.`);
    });
    checkTools(n.tools, w.tools);
    if (n.callBudget != null && n.callBudget > w.callBudget) {
      throw invalid('callBudget cannot be higher than the budget of the workspace.');
    }
  }
  routes.push(
    route({
      method: 'get',
      path: '/grants',
      id: 'listGrants',
      summary: 'List grants, optionally of one workspace or user',
      description:
        'With `limit` or `cursor`: one page ordered by id, each grant with the names of its user and workspace.',
      access: 'owner or admin',
      status: 200,
      query: S.grantQuery,
      response: S.listOf(S.grantListView),
      async handle({ principal, query, storage: st }) {
        requireAdmin(principal);
        if (isPaged(query)) {
          const filter = {
            ...(query.workspaceId === undefined ? {} : { workspaceId: query.workspaceId }),
            ...(query.userId === undefined ? {} : { userId: query.userId }),
          };
          return pageEnvelope(
            await st.listGrantsPage(filter, pageArgs(query)),
            query,
            (g) => g.id,
            (g) => ({ ...grantView(g), userName: g.userName, workspaceName: g.workspaceName }),
          );
        }
        return {
          items: (
            await st.listGrants({
              ...(query.workspaceId === undefined ? {} : { workspaceId: query.workspaceId }),
              ...(query.userId === undefined ? {} : { userId: query.userId }),
            })
          ).map(grantView),
        };
      },
    }),
    route({
      method: 'post',
      path: '/grants',
      id: 'createGrant',
      reauth: true,
      recentAuth: true,
      summary: 'Give a user access to a workspace, optionally narrowed',
      description:
        'A grant can only narrow the workspace (ADR-0014): its scopes, groups, tools and call budget must lie within the workspace. One grant per user and workspace. `groups: null` means every group of the workspace except `admin`: the admin group (ADR-0020) is given only by naming it in `groups`, and only the owner may (an administrator gets 403 otherwise).',
      access: 'owner or admin',
      status: 201,
      body: S.grantCreate,
      response: S.grantView,
      async handle({ principal, body, now, audited, storage: st }) {
        requireAdmin(principal);
        const w = await loadWorkspace(body.workspaceId);
        // `groups: null` never carries the admin group (it means every group but admin): only a grant that names it.
        if (grantHasAdmin(w.groups, body.groups)) {
          requireOwnerForAdminData(principal, 'give a grant the admin group');
        }
        if (namesWrites(body.groups)) requireOwnerForWrites(principal, 'give a grant the writes group');
        await loadUser(body.userId);
        if (w.mode === 'pass-through' && body.scopes !== null) {
          throw invalid('A pass-through workspace has no stored scopes to narrow.');
        }
        await checkNarrowing(w, body);
        if ((await st.listGrants({ workspaceId: w.id, userId: body.userId })).length > 0) {
          throw conflict('This user already has a grant on this workspace. Change that one.');
        }
        // Setting a quota this way is setting it: the same rule as for a change (ADR-0026).
        if (
          body.dailyQuota !== null &&
          principal.user.role !== 'owner' &&
          (await st.holdsManagedGrant(body.userId))
        ) {
          throw forbidden(
            'This person has the writes or admin group in a grant: only an owner sets their daily quota (ADR-0021).',
          );
        }
        const row: GrantRow = {
          id: newId(),
          workspaceId: w.id,
          userId: body.userId,
          scopes: body.scopes === null ? null : [...new Set(body.scopes)],
          groups: body.groups === null ? null : [...new Set(body.groups)],
          tools: body.tools === null ? null : [...new Set(body.tools)],
          callBudget: body.callBudget,
          dailyQuota: body.dailyQuota,
          createdAt: now,
        };
        await st.createGrant(row, audited('grant.create', row.id, { workspaceId: w.id }));
        return grantView(row);
      },
    }),
    route({
      method: 'get',
      path: '/grants/:id',
      id: 'getGrant',
      summary: 'Read a grant',
      access: 'owner or admin',
      status: 200,
      params: S.idParams,
      response: S.grantView,
      async handle({ principal, params, storage: st }) {
        requireAdmin(principal);
        const g = await st.getGrant(params.id);
        if (g === undefined) throw notFound('grant');
        return grantView(g);
      },
    }),
    route({
      method: 'patch',
      path: '/grants/:id',
      id: 'updateGrant',
      reauth: true,
      recentAuth: true,
      summary: 'Change the narrowing of a grant (null clears a field)',
      description:
        "Changing a grant that gives the admin group, or giving it, is the owner's (ADR-0020); an administrator gets 403. `groups: null` never carries the admin group.",
      access: 'owner or admin',
      status: 200,
      params: S.idParams,
      body: S.grantPatch,
      response: S.grantView,
      async handle({ principal, params, body, audited, storage: st }) {
        requireAdmin(principal);
        const g = await st.getGrant(params.id);
        if (g === undefined) throw notFound('grant');
        const w = await loadWorkspace(g.workspaceId);
        // A grant that gives the admin group, before or after the change, is changed by the owner only.
        const nextGroups = body.groups === undefined ? g.groups : body.groups;
        if (grantHasAdmin(w.groups, g.groups) || grantHasAdmin(w.groups, nextGroups)) {
          requireOwnerForAdminData(principal, 'change a grant that gives the admin group');
        }
        if (namesWrites(g.groups) || namesWrites(nextGroups)) {
          requireOwnerForWrites(principal, 'change a grant that has the writes group');
        }
        // The quota of somebody who holds writes or admin anywhere is the owner's too (ADR-0021, ADR-0026).
        if (
          body.dailyQuota !== undefined &&
          body.dailyQuota !== (g.dailyQuota ?? null) &&
          principal.user.role !== 'owner' &&
          (await st.holdsManagedGrant(g.userId))
        ) {
          throw forbidden(
            'This person has the writes or admin group in a grant: only an owner changes their daily quota (ADR-0021).',
          );
        }
        await checkNarrowing(w, body);
        const patch: Parameters<Storage['updateGrant']>[1] = {
          ...(body.scopes === undefined ? {} : { scopes: body.scopes }),
          ...(body.groups === undefined ? {} : { groups: body.groups }),
          ...(body.tools === undefined ? {} : { tools: body.tools }),
          ...(body.callBudget === undefined ? {} : { callBudget: body.callBudget }),
          ...(body.dailyQuota === undefined ? {} : { dailyQuota: body.dailyQuota }),
        };
        await st.updateGrant(g.id, patch, audited('grant.update', g.id, { workspaceId: g.workspaceId }), {
          expectGroups: g.groups,
        });
        return grantView((await st.getGrant(g.id)) as GrantRow);
      },
    }),
    route({
      method: 'delete',
      path: '/grants/:id',
      id: 'deleteGrant',
      summary: 'Remove a grant',
      access: 'owner or admin',
      status: 204,
      params: S.idParams,
      async handle({ principal, params, audited, storage: st }) {
        requireAdmin(principal);
        const g = await st.getGrant(params.id);
        if (g === undefined) throw notFound('grant');
        // Removing the grant and giving it again would lift a quota only an owner may change (ADR-0026).
        if (
          (g.dailyQuota ?? null) !== null &&
          principal.user.role !== 'owner' &&
          (await st.holdsManagedGrant(g.userId))
        ) {
          throw forbidden(
            'This grant has a daily quota and the person has the writes or admin group: only an owner removes it. To cut access now, disable the person (ADR-0026).',
          );
        }
        await st.deleteGrant(g.id, audited('grant.delete', g.id, { workspaceId: g.workspaceId }));
        return undefined;
      },
    }),
  );

  // ================= changes (ADR-0021): proposed writes, visible to the people who may decide them
  const changeAccess = { tools: deps.tools, hardCallBudget: deps.hardCallBudget };
  const noChange = () => notFound('change');
  /** The change and the caller's access to it; a change they may not see looks like no change. */
  async function visibleChange(
    principal: Principal,
    id: string,
    now: number,
  ): Promise<{ change: ChangeRecord; access: EffectiveAccess }> {
    const change = await storage.getChange(id);
    if (change === undefined || change.workspaceId === null) throw noChange();
    const workspace = await storage.getWorkspace(change.workspaceId);
    if (workspace === undefined) throw noChange();
    const rows = await storage.loadAccess(principal.user.id, workspace.name);
    const access = writerAccess(rows, changeAccess, now);
    if (access === undefined || !canSee(access, change)) throw noChange();
    return { change, access };
  }
  /** The change as it is now, for the answer of a decision. */
  async function changeNow(principal: Principal, id: string): Promise<ChangeView> {
    const now = clock.now();
    const found = await visibleChange(principal, id, now);
    return viewsFor(storage, principal, now).view(found.access, found.change);
  }
  const viewsFor = (st: Storage, principal: Principal, now: number) =>
    changeViews(
      st,
      changeAccess,
      principal.user.id,
      now,
      principal.via === 'session' && isTokenSession(principal.session),
    );
  const sessionOnly = 'any role, with a panel session, and the writes group and the scope of the change';

  routes.push(
    route({
      method: 'get',
      path: '/changes',
      id: 'listChanges',
      summary: 'List the proposed changes you may decide on, newest first',
      description:
        'Always a page (default 50, at most 100). Only changes of workspaces and scopes where your own access includes the writes group at this moment; for anybody else, administrators too, the page is empty.',
      access: 'any role; only your own writes access counts',
      audience: 'any',
      status: 200,
      query: S.changeQuery,
      response: S.listOf(S.changeView),
      async handle({ principal, query, now, storage: st }) {
        const accesses = (await st.loadAllAccess(principal.user.id, 50))
          .map((rows) => writerAccess(rows, changeAccess, now))
          .filter((a) => a !== undefined)
          .filter((a) => query.workspaceId === undefined || a.workspace.id === query.workspaceId);
        const page = pageArgs(query, USER_CURSOR_KEY);
        const found = await st.listChangesPage(accesses.flatMap(visibilityOf), {
          ...page,
          limit: Math.min(100, page.limit ?? 50),
        });
        const envelope = pageEnvelope(
          found,
          query,
          (c) => `${c.createdAt}:${c.id}`,
          (c) => c,
          USER_CURSOR_KEY,
        );
        const views = viewsFor(st, principal, now);
        const byWorkspace = new Map(accesses.map((a) => [a.workspace.id, a]));
        await views.prime(envelope.items, new Map(accesses.map((a) => [a.workspace.id, a.workspace])));
        const items: ChangeView[] = [];
        for (const change of envelope.items) {
          items.push(await views.view(byWorkspace.get(change.workspaceId ?? '') as EffectiveAccess, change));
        }
        return { ...envelope, items };
      },
    }),
    route({
      method: 'get',
      path: '/changes/:id',
      id: 'getChange',
      summary: 'Read a proposed change with every difference',
      access: 'any role with the writes group and the scope; 404 for anybody else',
      audience: 'any',
      status: 200,
      params: S.idParams,
      response: S.changeView,
      async handle({ principal, params }) {
        return changeNow(principal, params.id);
      },
    }),
    route({
      method: 'post',
      path: '/changes/:id/approve',
      id: 'approveChange',
      summary: 'Approve a proposed change and apply it',
      description:
        'Needs a sign-in in the last 10 minutes. The access of the approver and of the requester is checked again. The write is sent once; `status` says what became of it (`applied`, `failed`: nothing changed, `unknown`: not confirmed). 409: the change can no longer be approved; 429: the write or rate limit.',
      access: sessionOnly,
      audience: 'me',
      reauth: true,
      recentAuth: true,
      status: 200,
      params: S.idParams,
      response: S.changeApproved,
      async handle({ principal, params, now, requestId, changeRuntime }) {
        const { change, access } = await visibleChange(principal, params.id, now);
        if (principal.via !== 'session' || changeRuntime === undefined) {
          throw forbidden('Approve a change on its page, signed in.');
        }
        const blocked = await viewsFor(storage, principal, now).blockedReason(access, change);
        if (blocked !== null) {
          throw new AdminError(
            blocked === 'session' ? 403 : 409,
            ErrorCode.ApprovalInvalid,
            BLOCKED_TEXT[blocked],
          );
        }
        const approval = await changeRuntime({
          change,
          access,
          sessionId: principal.session.id,
          requestId,
        });
        if (approval.result === undefined && !approval.claimed) {
          if (!isLbError(approval.error)) throw approval.error;
          const limited =
            approval.error.code === ErrorCode.WriteLimit ||
            approval.error.code === ErrorCode.UpstreamRateLimited;
          throw new AdminError(limited ? 429 : 409, approval.error.code, approval.error.message);
        }
        const view = await changeNow(principal, params.id);
        // A claimed change is finished even when applying it failed: the answer says how.
        const status =
          approval.result?.status ??
          (view.status === 'applied' || view.status === 'failed' ? view.status : 'unknown');
        return {
          change: view,
          status,
          outcome: approval.result?.outcome ?? view.outcome ?? ErrorCode.Internal,
        };
      },
    }),
    route({
      method: 'post',
      path: '/changes/:id/reject',
      id: 'rejectChange',
      summary: 'Reject a proposed change; nothing is sent',
      access: sessionOnly,
      audience: 'me',
      status: 200,
      params: S.idParams,
      response: S.changeView,
      async handle({ principal, params, now, requestId, storage: st }) {
        const { change } = await visibleChange(principal, params.id, now);
        if (principal.via !== 'session') throw forbidden('Reject a change on its page, signed in.');
        const store = changeStore(st, () => ({
          requestId,
          userId: principal.user.id,
          tokenId: null,
          connectionId: null,
          sessionId: principal.session.id,
        }));
        const pending = statusAt(change, now) === 'pending';
        if (!pending || !(await store.reject({ id: change.id, by: principal.user.id, now }))) {
          throw new AdminError(409, ErrorCode.ApprovalInvalid, BLOCKED_TEXT.status);
        }
        return changeNow(principal, params.id);
      },
    }),
  );

  // ================= audit
  routes.push(
    route({
      method: 'get',
      path: '/audit',
      id: 'queryAudit',
      summary: 'Query the audit log, newest first',
      description:
        'Rows hold argument names, never values. Filters (`userId`, `workspaceId`, `action`, `name` or `namePrefix`, `outcome`, `errorsOnly`, `since`, `until`) combine; page backwards with `beforeId` from `nextBeforeId`.',
      access: 'owner or admin',
      status: 200,
      query: S.auditQuery,
      response: S.auditPage,
      async handle({ principal, query, storage: st }) {
        requireAdmin(principal);
        const limit = Math.min(1000, Math.max(1, query.limit ?? 100));
        const rows = await st.queryAudit({
          ...(query.userId === undefined ? {} : { userId: query.userId }),
          ...(query.workspaceId === undefined ? {} : { workspaceId: query.workspaceId }),
          ...(query.action === undefined ? {} : { action: query.action }),
          ...(query.name === undefined ? {} : { name: query.name }),
          ...(query.namePrefix === undefined ? {} : { namePrefix: query.namePrefix }),
          ...(query.outcome === undefined ? {} : { outcome: query.outcome }),
          ...(query.errorsOnly === true ? { errorsOnly: true } : {}),
          ...(query.since === undefined ? {} : { since: query.since }),
          ...(query.until === undefined ? {} : { until: query.until }),
          ...(query.beforeId === undefined ? {} : { beforeId: query.beforeId }),
          limit: limit + 1,
        });
        // One row more than the page: a cursor is returned only when there is a next page.
        const page = rows.slice(0, limit);
        return {
          items: page.map((r) => ({ ...r, scopes: [...r.scopes], argNames: [...r.argNames] })),
          nextBeforeId: rows.length > limit ? (page[page.length - 1]?.id ?? null) : null,
        };
      },
    }),
  );

  // ================= usage
  const dayMs = 86_400_000;
  const MAX_USAGE_DAYS = 90;
  /** The validated range of a usage query: both ends inclusive, at most 90 days, `to` defaulting to today (UTC). */
  function usageRange(
    query: { workspace?: string | undefined; from?: string | undefined; to?: string | undefined },
    now: number,
  ): { fromDay: string; toDay: string; workspaceId?: string } {
    const parse = (day: string): number => {
      const t = Date.parse(`${day}T00:00:00Z`);
      if (Number.isNaN(t) || new Date(t).toISOString().slice(0, 10) !== day) {
        throw invalid('Query: from and to must be real dates, YYYY-MM-DD.');
      }
      return t;
    };
    const toDay = query.to ?? new Date(now).toISOString().slice(0, 10);
    const toT = parse(toDay);
    const fromDay = query.from ?? new Date(toT - 29 * dayMs).toISOString().slice(0, 10);
    const fromT = parse(fromDay);
    if (fromT > toT) throw invalid('Query: from must not be after to.');
    if ((toT - fromT) / dayMs + 1 > MAX_USAGE_DAYS) {
      throw invalid(`Query: the range is at most ${MAX_USAGE_DAYS} days.`);
    }
    return { fromDay, toDay, ...(query.workspace === undefined ? {} : { workspaceId: query.workspace }) };
  }
  routes.push(
    route({
      method: 'get',
      path: '/usage',
      id: 'getUsage',
      summary: 'Calls and upstream requests per workspace and day',
      description:
        'Daily totals, UTC days, at most 90 days (default: the last 30). Compare `upstreamRequests` with the workspace `dailyQuota`. Days without calls are left out.',
      access: 'owner or admin',
      status: 200,
      query: S.usageQuery,
      response: S.usagePage,
      async handle({ principal, query, now, storage: st }) {
        requireAdmin(principal);
        const range = usageRange(query, now);
        return { from: range.fromDay, to: range.toDay, items: await st.listUsage(range) };
      },
    }),
    route({
      method: 'get',
      path: '/usage/tools',
      id: 'getToolUsage',
      summary: 'Calls and upstream requests per workspace, day and tool',
      description: 'Same range rules as `/usage`. Counts started when per-tool counting was introduced.',
      access: 'owner or admin',
      status: 200,
      query: S.usageQuery,
      response: S.toolUsagePage,
      async handle({ principal, query, now, storage: st }) {
        requireAdmin(principal);
        const range = usageRange(query, now);
        return { from: range.fromDay, to: range.toDay, items: await st.listToolUsage(range) };
      },
    }),
    route({
      method: 'get',
      path: '/usage/users',
      id: 'getUserUsage',
      summary: 'Calls and upstream requests per workspace, user and day',
      description:
        'Same range rules as `/usage`. Compare `upstreamRequests` with the `dailyQuota` of the grant. Counts started when per-grant counting was introduced.',
      access: 'owner or admin',
      status: 200,
      query: S.usageQuery,
      response: S.userUsagePage,
      async handle({ principal, query, now, storage: st }) {
        requireAdmin(principal);
        const range = usageRange(query, now);
        return { from: range.fromDay, to: range.toDay, items: await st.listGrantUsage(range) };
      },
    }),
    route({
      method: 'get',
      path: '/me/usage',
      id: 'getMyUsage',
      summary: 'Your own usage and quota per workspace',
      description:
        'Your calls of the last 30 days (UTC) in every workspace you have a grant on, with the quota of your grant and of the workspace. Never anybody else.',
      audience: 'any',
      access: 'any role; only your own usage',
      status: 200,
      response: S.myUsagePage,
      async handle({ principal, now, storage: st }) {
        const range = usageRange({}, now);
        const userId = principal.user.id;
        // Two queries whatever the number of grants (ADR-0016).
        const accesses = await st.loadAllAccess(userId, 50);
        const rows = await st.listGrantUsage({ ...range, userId });
        const names = new Map(accesses.map((a) => [a.workspace.id, a.workspace.name]));
        const today = new Map(rows.filter((r) => r.day === range.toDay).map((r) => [r.workspaceId, r]));
        return {
          from: range.fromDay,
          to: range.toDay,
          workspaces: accesses.map((a) => ({
            workspace: a.workspace.name,
            dailyQuota: a.grant.dailyQuota ?? null,
            workspaceDailyQuota: a.workspace.dailyQuota,
            usedToday: today.get(a.workspace.id)?.upstreamRequests ?? 0,
          })),
          items: rows.flatMap((r) => {
            const workspace = names.get(r.workspaceId);
            return workspace === undefined
              ? []
              : [{ workspace, day: r.day, calls: r.calls, upstreamRequests: r.upstreamRequests }];
          }),
        };
      },
    }),
  );

  // ================= sessions, identities and setup codes (ADR-0017)
  /** Owners manage anyone's sessions and sign-ins; admins those of members and their own. */
  async function manageable(p: Principal, userId: string): Promise<UserRow> {
    requireAdmin(p);
    const target = await loadUser(userId);
    if (!mayManageTokens(p, target)) {
      throw forbidden('Only an owner manages the sessions and sign-ins of owners and admins.');
    }
    return target;
  }
  async function sessionsOf(
    st: Storage,
    principal: Principal,
    userId: string,
    now: number,
    query: { limit?: number | undefined; cursor?: string | undefined },
  ): Promise<z.infer<typeof S.sessionPage>> {
    const limit = Math.min(SESSION_PAGE_MAX, Math.max(1, query.limit ?? SESSION_PAGE_DEFAULT));
    const rows = await st.listSessions(userId, now, {
      limit: limit + 1,
      ...(query.cursor === undefined ? {} : { after: decodeSessionCursor(query.cursor) }),
    });
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    const currentId = principal.via === 'session' ? principal.session.id : undefined;
    return {
      items: page.map((s) => sessionView(s, s.id === currentId)),
      nextCursor: rows.length > limit && last !== undefined ? encodeSessionCursor(last) : null,
    };
  }
  routes.push(
    route({
      method: 'get',
      path: '/users/:id/sessions',
      id: 'listUserSessions',
      summary: "List a user's live panel sessions, newest first (never the cookie secret)",
      access: 'owner or admin (owner for owners and admins)',
      status: 200,
      params: S.idParams,
      query: S.sessionQuery,
      response: S.sessionPage,
      async handle({ principal, params, query, now, storage: st }) {
        const target = await manageable(principal, params.id);
        return sessionsOf(st, principal, target.id, now, query);
      },
    }),
    route({
      method: 'delete',
      path: '/sessions/:id',
      id: 'revokeSession',
      summary: 'End a panel session',
      access: 'owner or admin (owner for owners and admins)',
      status: 204,
      params: S.idParams,
      async handle({ principal, params, now, audited, storage: st }) {
        requireAdmin(principal);
        const session = await st.getSession(params.id);
        if (session === undefined) throw notFound('session');
        await manageable(principal, session.userId);
        await st.revokeSession(session.id, now, audited('session.revoke', session.id));
        return undefined;
      },
    }),
    route({
      method: 'get',
      path: '/users/:id/identities',
      id: 'listUserIdentities',
      summary:
        "List the sign-in identities bound to a user (provider and date; never the provider's subject)",
      access: 'owner or admin (owner for owners and admins)',
      status: 200,
      params: S.idParams,
      response: z.object({ items: z.array(S.identityView) }),
      async handle({ principal, params, storage: st }) {
        const target = await manageable(principal, params.id);
        return { items: (await st.listIdentities(target.id)).map(identityView) };
      },
    }),
    route({
      method: 'delete',
      path: '/identities/:id',
      id: 'deleteIdentity',
      summary: 'Unbind a sign-in identity from a user',
      description:
        'The person can sign in with that provider again only through an admin pre-created email match or a setup code. The sessions that sign-in opened end.',
      access: 'owner or admin (owner for owners and admins)',
      reauth: true,
      recentAuth: true,
      status: 204,
      params: S.idParams,
      async handle({ principal, params, audited, storage: st }) {
        requireAdmin(principal);
        const identity = await st.getIdentity(params.id);
        if (identity === undefined) throw notFound('identity');
        await manageable(principal, identity.userId);
        const unmanaged = principal.user.role !== 'owner';
        if (unmanaged && (await st.holdsManagedGrant(identity.userId))) throw forbidden(managedByOwnersText);
        try {
          await st.deleteIdentity(identity.id, audited('identity.delete', identity.id), {
            ...(unmanaged ? { unmanagedUser: identity.userId } : {}),
          });
        } catch (error) {
          if (error instanceof StorageGuardError) throw forbidden(managedByOwnersText);
          throw error;
        }
        return undefined;
      },
    }),
    route({
      method: 'post',
      path: '/setup-codes',
      id: 'createSetupCode',
      summary: 'Create a one-time setup code that binds a sign-in identity to an owner or admin',
      description:
        'The code is in the response once. It lives 30 minutes by default (5 to 120), works once and is typed into the form at `/auth/setup`, so it never travels in a URL. With `userId` it binds that owner or admin; without, the first owner (no users yet) or the only owner who has no identity for the chosen provider.',
      access: 'owner',
      reauth: true,
      recentAuth: true,
      status: 201,
      body: S.setupCodeCreate,
      bodyOptional: true,
      response: S.setupCodeCreated,
      async handle({ principal, body, now, audited, storage: st, requestId }) {
        requireOwner(principal);
        const userId = body?.userId ?? null;
        if (userId !== null) {
          const target = await loadUser(userId);
          if (target.disabledAt !== null || target.role === 'member') {
            throw invalid('A setup code binds an enabled owner or admin.');
          }
        }
        const id = newId();
        const issued = await issueSetupCode(
          { storage: st, random },
          {
            id,
            now,
            userId,
            createdBy: principal.user.id,
            ...(body?.minutes === undefined ? {} : { minutes: body.minutes }),
            audit: audited('setup-code.create', id, { requestId }).audit,
          },
        );
        return { id, code: issued.code, expiresAt: issued.expiresAt, userId };
      },
    }),
    route({
      method: 'get',
      path: '/me/sessions',
      id: 'listMySessions',
      summary: 'List your own live panel sessions, newest first',
      access: 'any role, with a panel session (a device token is refused)',
      audience: 'me',
      status: 200,
      query: S.sessionQuery,
      response: S.sessionPage,
      async handle({ principal, query, now, storage: st }) {
        return sessionsOf(st, principal, principal.user.id, now, query);
      },
    }),
    route({
      method: 'delete',
      path: '/me/sessions/:id',
      id: 'revokeMySession',
      summary: 'End one of your own panel sessions',
      access: 'any role, with a panel session (a device token is refused)',
      audience: 'me',
      status: 204,
      params: S.idParams,
      async handle({ principal, params, now, audited, storage: st }) {
        const session = await st.getSession(params.id);
        // Another person's session looks like no session at all.
        if (session === undefined || session.userId !== principal.user.id) throw notFound('session');
        await st.revokeSession(session.id, now, audited('session.revoke', session.id));
        return undefined;
      },
    }),
  );

  // ================= self-service: tokens, grants and personal scopes (ADR-0017, ADR-0018)
  // Every route here is `audience: 'me'`: a panel session only (a device token of any scope gets the refusal in the
  // dispatcher), and each one acts on the caller's own records: another user's id looks like no record at all.
  const mineOnly = 'any role, with a panel session (a device token is refused)';

  /** Opens the stored key of a personal scope and checks it against `raw`; the result is stored with its audit row. */
  async function checkMine(
    row: MemberScopeRow,
    raw: RawScope,
    audited: AuditedFn,
    name = 'member-scope.check',
    knownKey?: Secret,
  ): Promise<CheckResult> {
    await chargeProbe(row);
    const run = deps.probe ?? ((k: Secret, r: RawScope) => checkKey(validateDeps, k, r));
    let result: CheckResult;
    try {
      const key = knownKey ?? (await open(deps.ring, 'member-scope', row.id, row.sealed));
      result = await run(key, raw);
    } catch (error) {
      if (!(error instanceof SealError)) throw error;
      result = {
        ok: false,
        status: 'failed',
        code: 'LB_INTERNAL',
        message:
          'The stored key cannot be opened with the configured master keys. Set the key again, or ask an administrator.',
        checkedAt: clock.now(),
        scope: raw.name,
      };
    }
    await storage.setMemberScopeStatus(
      row.id,
      result.status,
      result.code,
      result.checkedAt,
      statusAudit(audited, row.id, name)(result),
    );
    return result;
  }
  /**
   * Claims the slot of one probe of a personal scope: an atomic conditional write of its check time, so parallel
   * requests cannot all pass a check made before any of them wrote (409 for the losers). Every route that probes a
   * personal scope claims first; creating a scope claims by inserting the row with its check time set.
   */
  async function claimProbe(row: MemberScopeRow): Promise<void> {
    if (!(await tryClaimProbe(row)))
      throw conflict('This scope was checked a moment ago. Wait a few seconds.');
  }
  /** The same claim without the refusal: a change is still saved when its check must wait (status stays unknown). */
  function tryClaimProbe(row: MemberScopeRow): Promise<boolean> {
    return storage.claimCheck('member-scope', row.id, clock.now(), MEMBER_CHECK_MIN_INTERVAL_MS);
  }
  /** Charges the probe to the scope's bucket and the user's shared bucket, as its tool calls are charged (429 when full). */
  async function chargeProbe(row: MemberScopeRow): Promise<void> {
    if (deps.rateLimiter === undefined) return;
    const now = clock.now();
    const decision = await deps.rateLimiter.takeAll(
      [`credential:${memberCredentialId(row.id)}`, `credential:user:${row.userId}`],
      1,
      now,
    );
    if (!decision.ok) {
      throw rateLimited(
        `This server is limiting checks of your keys. Wait ${decision.retryAfterSeconds} seconds and try again.`,
      );
    }
  }
  function memberScopeRaw(row: MemberScopeRow): RawScope {
    const parsed = S.commerceScopeConfig.safeParse(storedConfig(row));
    if (!parsed.success) throw conflict(`The stored configuration of scope "${row.name}" is not valid.`);
    return checkedScope(row.name, parsed.data);
  }
  /** A personal scope of the caller; another user's looks like no record. */
  async function myScope(p: Principal, id: string): Promise<MemberScopeRow> {
    const row = await storage.getMemberScope(id);
    if (row === undefined || row.userId !== p.user.id) throw notFound('personal scope');
    return row;
  }

  routes.push(
    route({
      method: 'get',
      path: '/me/grants',
      id: 'listMyGrants',
      summary: 'Your workspaces with what you are offered in each',
      description:
        'For every grant: the effective groups, tools, call budget, workspace scopes after the grant, your personal scopes (when the workspace allows them) and the MCP path.',
      access: mineOnly,
      audience: 'me',
      status: 200,
      response: z.object({ items: z.array(S.myGrantView) }),
      async handle({ principal, now, storage: st }) {
        // One joined query for every grant (at most 50), not one per grant: a request stays far below the 50 queries
        // a Worker on the Free plan may make.
        const rows = await st.loadAllAccess(principal.user.id, 50);
        const items: Array<z.infer<typeof S.myGrantView>> = [];
        for (const rowsOfGrant of rows) {
          const w = rowsOfGrant.workspace;
          const resolved = resolveAccess(rowsOfGrant, {
            now,
            tools: deps.tools,
            hardCallBudget: deps.hardCallBudget ?? HARD_LIMITS.callBudget,
            monitors: deps.monitors !== undefined,
          });
          const a = resolved.ok ? resolved.access : undefined;
          items.push({
            workspace: w.name,
            mode: w.mode,
            available: a !== undefined,
            groups: a === undefined ? [] : [...a.groups],
            tools: a === undefined ? [] : [...a.toolNames],
            hiddenByBudget: a === undefined ? [] : [...a.hiddenByBudget],
            callBudget: a?.callBudget ?? null,
            dailyQuota: a?.dailyQuota ?? null,
            scopes: a === undefined ? [] : a.scopes.map((x) => x.scope.name),
            defaultScope: a?.defaultScope ?? null,
            memberScopes: w.memberScopes && w.mode === 'stored',
            personalScopes: a === undefined ? [] : a.personalScopes.map((m) => m.name),
            skippedPersonal: a === undefined ? [] : [...a.skippedPersonal],
            mcpPath: `/mcp/${w.name}`,
          });
        }
        items.sort((x, y) => (x.workspace < y.workspace ? -1 : x.workspace > y.workspace ? 1 : 0));
        return { items };
      },
    }),
    route({
      method: 'get',
      path: '/me/tokens',
      id: 'listMyTokens',
      summary: 'Your own device tokens (prefix, name and dates; never the token)',
      access: mineOnly,
      audience: 'me',
      status: 200,
      response: z.object({ items: z.array(S.tokenView) }),
      async handle({ principal, storage: st }) {
        return { items: (await st.listTokens(principal.user.id)).map(tokenView) };
      },
    }),
    route({
      method: 'post',
      path: '/me/tokens',
      id: 'createMyToken',
      reauth: true,
      recentAuth: true,
      summary: 'Create an `mcp` device token for yourself',
      description:
        'For your own agent configuration: it reaches `/mcp/*` only, with exactly your access. The token is in the response once and cannot be read again. At most 20 live tokens per user. An `admin` token is never created here.',
      access: mineOnly,
      audience: 'me',
      status: 201,
      body: S.meTokenCreate,
      response: S.tokenCreated,
      async handle({ principal, body, now, audited, storage: st }) {
        if ((await st.countLiveTokens(principal.user.id, now)) >= MAX_LIVE_TOKENS_PER_USER) {
          throw conflict(`You hold at most ${MAX_LIVE_TOKENS_PER_USER} live tokens. Revoke one first.`);
        }
        for (let attempt = 1; ; attempt++) {
          const generated = await generateToken((n) => random.bytes(n));
          const row: DeviceTokenRow = {
            id: newId(),
            userId: principal.user.id,
            name: body.name,
            scope: 'mcp',
            prefix: generated.prefix,
            hash: generated.hash,
            createdAt: now,
            expiresAt: tokenExpiry(now, body.expiresInDays),
            lastUsedAt: null,
            revokedAt: null,
            // A token made with a credential somebody else issued is theirs, not the person's own (ADR-0021).
            issuedBy: (await untrustedIssuer(st, principal)) ?? principal.user.id,
          };
          try {
            // The cap is checked again inside the insert, so parallel creates cannot pass the count above together.
            await st.createToken(row, audited('token.create', row.id), { cap: MAX_LIVE_TOKENS_PER_USER });
          } catch (error) {
            if (error instanceof StorageGuardError) {
              throw conflict('The live token limit was reached. Revoke a token first.');
            }
            if (error instanceof StorageConflictError && attempt < 3) continue;
            throw error;
          }
          return { ...tokenView(row), token: generated.token };
        }
      },
    }),
    route({
      method: 'delete',
      path: '/me/tokens/:id',
      id: 'revokeMyToken',
      summary: 'Revoke one of your own device tokens',
      access: mineOnly,
      audience: 'me',
      status: 204,
      params: S.idParams,
      async handle({ principal, params, now, audited, storage: st }) {
        const token = await st.getToken(params.id);
        // Another person's token looks like no token at all.
        if (token === undefined || token.userId !== principal.user.id) throw notFound('token');
        await st.revokeToken(token.id, now, audited('token.revoke', token.id));
        return undefined;
      },
    }),
    route({
      method: 'get',
      path: '/me/scopes',
      id: 'listMyScopes',
      summary: 'Your personal scopes (name, hint and last check; never the key)',
      access: mineOnly,
      audience: 'me',
      status: 200,
      response: z.object({ items: z.array(S.memberScopeView) }),
      async handle({ principal, storage: st }) {
        return { items: (await st.listMemberScopes(principal.user.id)).map(memberScopeView) };
      },
    }),
    route({
      method: 'post',
      path: '/me/scopes',
      id: 'createMyScope',
      reauth: true,
      recentAuth: true,
      summary: 'Add a personal scope with your own storefront key, and check it',
      description:
        'Usable only by you, and only in workspaces that allow personal scopes (ADR-0018). The key travels in the body only and is stored sealed; nobody can read it back, not even an owner. The scope never replaces a workspace scope of the same name. A failed check still saves the scope, with status `failed`. At most 10 per user. Commerce scopes only (`catalog-service` or `search`).',
      access: mineOnly,
      audience: 'me',
      status: 201,
      body: S.memberScopeCreate,
      response: S.memberScopeWithCheck,
      async handle({ principal, body, now, audited, storage: st }) {
        const mine = await st.listMemberScopes(principal.user.id);
        if (mine.length >= S.MAX_MEMBER_SCOPES_PER_USER) {
          throw conflict(
            `You may hold at most ${S.MAX_MEMBER_SCOPES_PER_USER} personal scopes. Delete one first.`,
          );
        }
        if (mine.some((m) => m.name === body.name))
          throw conflict('You already have a personal scope with this name.');
        const [grants, workspaces] = await Promise.all([
          st.listGrants({ userId: principal.user.id }),
          st.listWorkspaces(),
        ]);
        const granted = new Set(grants.map((g) => g.workspaceId));
        if (!workspaces.some((w) => granted.has(w.id) && w.memberScopes && w.mode === 'stored')) {
          throw conflict(
            'None of your workspaces allows personal scopes. Ask an administrator to allow them.',
          );
        }
        const raw = checkedScope(body.name, body.config);
        const id = newId();
        const key = new Secret(body.key);
        const row: MemberScopeRow = {
          id,
          userId: principal.user.id,
          name: body.name,
          config: configJson(raw),
          sealed: await seal(deps.ring, 'member-scope', id, body.key),
          hint: key.hint(),
          status: 'unknown',
          statusCode: null,
          // The row is born holding the claim of its first check.
          checkedAt: now,
          createdAt: now,
          updatedAt: now,
        };
        try {
          await st.createMemberScope(row, audited('member-scope.create', id), S.MAX_MEMBER_SCOPES_PER_USER);
        } catch (error) {
          if (error instanceof StorageGuardError) {
            throw conflict(
              `You may hold at most ${S.MAX_MEMBER_SCOPES_PER_USER} personal scopes. Delete one first.`,
            );
          }
          throw error;
        }
        const check = await checkMine(row, raw, audited, 'member-scope.check', key);
        return { ...memberScopeView((await st.getMemberScope(id)) as MemberScopeRow), check };
      },
    }),
    route({
      method: 'patch',
      path: '/me/scopes/:id',
      id: 'updateMyScope',
      summary: 'Change the configuration of a personal scope, and check it',
      description: 'The name and the key do not change here. The configuration is replaced as a whole.',
      access: mineOnly,
      audience: 'me',
      status: 200,
      params: S.idParams,
      body: S.memberScopePatch,
      response: S.memberScopeWithCheck,
      async handle({ principal, params, body, now, audited, storage: st }) {
        const row = await myScope(principal, params.id);
        const raw = checkedScope(row.name, body.config);
        // Nothing changed: nothing to save and nothing to probe (a patch is not a free way to reach the storefront).
        if (configJson(raw) === row.config) return { ...memberScopeView(row), check: null };
        // A change is always saved (its status becomes unknown); it is checked only when the scope's check slot is free.
        const claimed = await tryClaimProbe(row);
        await st.updateMemberScopeConfig(
          row.id,
          configJson(raw),
          now,
          audited('member-scope.update', row.id),
        );
        const next = (await st.getMemberScope(row.id)) as MemberScopeRow;
        const check = claimed ? await checkMine(next, raw, audited) : null;
        return { ...memberScopeView((await st.getMemberScope(row.id)) as MemberScopeRow), check };
      },
    }),
    route({
      method: 'put',
      path: '/me/scopes/:id/key',
      id: 'setMyScopeKey',
      reauth: true,
      recentAuth: true,
      summary: 'Replace the key of a personal scope, and check it',
      access: mineOnly,
      audience: 'me',
      status: 200,
      params: S.idParams,
      body: S.memberScopeKeyBody,
      response: S.memberScopeWithCheck,
      async handle({ principal, params, body, now, audited, storage: st }) {
        const row = await myScope(principal, params.id);
        const key = new Secret(body.key);
        const claimed = await tryClaimProbe(row);
        await st.updateMemberScopeSecret(
          row.id,
          await seal(deps.ring, 'member-scope', row.id, body.key),
          key.hint(),
          now,
          audited('member-scope.set-key', row.id),
        );
        const next = (await st.getMemberScope(row.id)) as MemberScopeRow;
        const check = claimed
          ? await checkMine(next, memberScopeRaw(next), audited, 'member-scope.check', key)
          : null;
        return { ...memberScopeView((await st.getMemberScope(row.id)) as MemberScopeRow), check };
      },
    }),
    route({
      method: 'post',
      path: '/me/scopes/:id/test',
      id: 'testMyScope',
      summary: 'Check a personal scope now with one minimal search (cost 1)',
      description:
        'Uses your own key. At most once every 10 seconds per scope. The answer is our own code and sentence, never the key or upstream text.',
      access: mineOnly,
      audience: 'me',
      status: 200,
      params: S.idParams,
      response: S.checkResult,
      async handle({ principal, params, audited }) {
        const row = await myScope(principal, params.id);
        await claimProbe(row);
        return checkMine(row, memberScopeRaw(row), audited);
      },
    }),
    route({
      method: 'delete',
      path: '/me/scopes/:id',
      id: 'deleteMyScope',
      reauth: true,
      recentAuth: true,
      summary: 'Delete a personal scope and its sealed key',
      access: mineOnly,
      audience: 'me',
      status: 204,
      params: S.idParams,
      async handle({ principal, params, audited, storage: st }) {
        const row = await myScope(principal, params.id);
        await st.deleteMemberScope(row.id, audited('member-scope.delete', row.id));
        return undefined;
      },
    }),
    route({
      method: 'get',
      path: '/users/:id/member-scopes',
      id: 'listUserMemberScopes',
      summary: "List a user's personal scopes (name, hint and status; never the key)",
      description:
        'For oversight only: an owner or admin sees that a personal scope exists and its state, never its key, and cannot change it. They can delete it.',
      access: 'owner or admin (owner for owners and admins)',
      status: 200,
      params: S.idParams,
      response: z.object({ items: z.array(S.memberScopeView) }),
      async handle({ principal, params, storage: st }) {
        requireAdmin(principal);
        const target = await loadUser(params.id);
        if (!mayManageTokens(principal, target)) {
          throw forbidden('Only an owner sees the personal scopes of owners and admins.');
        }
        return { items: (await st.listMemberScopes(target.id)).map(memberScopeView) };
      },
    }),
    route({
      method: 'delete',
      path: '/member-scopes/:id',
      id: 'deleteMemberScope',
      summary: "Delete a user's personal scope",
      access: 'owner or admin (owner for owners and admins)',
      status: 204,
      params: S.idParams,
      async handle({ principal, params, audited, storage: st }) {
        requireAdmin(principal);
        const row = await st.getMemberScope(params.id);
        if (row === undefined) throw notFound('personal scope');
        const owner = await loadUser(row.userId);
        if (!mayManageTokens(principal, owner)) {
          throw forbidden('Only an owner deletes the personal scopes of owners and admins.');
        }
        await st.deleteMemberScope(row.id, audited('member-scope.delete', row.id));
        return undefined;
      },
    }),
  );

  // ================= OAuth connected apps, clients and the registration switch (ADR-0019, P6-07)
  // A connection is a user's record like a token: owners manage anyone's, admins those of members and their own, and a
  // person manages their own in the panel. Tokens and their hashes are never in an answer.
  const connectionView = (r: OAuthConnectionListRow): z.infer<typeof S.connectionView> => ({
    id: r.id,
    userId: r.userId,
    userName: r.userName,
    userRole: r.userRole,
    clientId: r.clientId,
    clientKind: r.clientKind,
    clientName: r.clientName,
    workspaceId: r.workspaceId,
    workspaceName: r.workspaceName,
    createdAt: r.createdAt,
    lastUsedAt: r.lastUsedAt,
    expiresAt: r.expiresAt,
    revokedAt: r.revokedAt,
    revokedReason: r.revokedReason,
  });
  const clientView = (r: OAuthClientListRow): z.infer<typeof S.oauthClientView> => ({
    id: r.id,
    kind: r.kind,
    name: r.name,
    redirectUris: [...r.redirectUris],
    authMethod: r.authMethod,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
    lastUsedAt: r.lastUsedAt,
    liveConnections: r.liveConnections,
    approvedAt: r.kind === 'dcr' ? r.approvedAt : null,
    pending: r.kind === 'dcr' && r.approvedAt === null,
  });
  const connectionKey = (r: OAuthConnectionListRow): string => userPageKey(r);
  const oauthSettings = async (st: Storage): Promise<z.infer<typeof S.oauthSettingsView>> => ({
    enabled: deps.oauth?.enabled === true,
    metadataHosts:
      deps.oauth === undefined
        ? []
        : deps.oauth.metadataHosts === 'any'
          ? 'any'
          : [...deps.oauth.metadataHosts],
    dcr: await dcrEnabled(st),
    pendingClients: await st.countPendingOAuthClients(),
  });
  routes.push(
    route({
      method: 'get',
      path: '/me/connections',
      id: 'listMyConnections',
      summary: 'List your own connected apps (OAuth connections), oldest first; never a token',
      description: `A page (default 50) ordered by creation time. A person holds at most 10 live connections; connecting the same app to the same workspace again replaces the old one.`,
      access: mineOnly,
      audience: 'me',
      status: 200,
      query: S.myConnectionQuery,
      response: S.listOf(S.connectionView),
      async handle({ principal, query, now, storage: st }) {
        const filter = { userId: principal.user.id, ...(query.state === 'all' ? {} : { liveAt: now }) };
        return pageEnvelope(
          await st.listOAuthConnectionsPage(filter, pageArgs(query, USER_CURSOR_KEY)),
          query,
          connectionKey,
          connectionView,
          USER_CURSOR_KEY,
        );
      },
    }),
    route({
      method: 'delete',
      path: '/me/connections/:id',
      id: 'revokeMyConnection',
      summary: 'Disconnect one of your own connected apps',
      description:
        'Its access and refresh tokens stop working at once; the app has to ask for consent again.',
      access: mineOnly,
      audience: 'me',
      status: 204,
      params: S.idParams,
      async handle({ principal, params, now, audited, storage: st }) {
        const row = await st.getOAuthConnection(params.id);
        // Another person's connection looks like no connection at all.
        if (row === undefined || row.userId !== principal.user.id) throw notFound('connection');
        await st.revokeOAuthConnection(row.id, 'user', now, audited('oauth.connection.revoke', row.id));
        return undefined;
      },
    }),
    route({
      method: 'get',
      path: '/connections',
      id: 'listConnections',
      summary: "List users' connected apps (OAuth connections), optionally of one user; never a token",
      description:
        'Always a page (default 50, at most 200) ordered by creation time, each with its user, workspace and client. Owners see every connection; admins those of members and their own.',
      access: 'owner or admin',
      status: 200,
      query: S.connectionQuery,
      response: S.listOf(S.connectionView),
      async handle({ principal, query, now, storage: st }) {
        requireAdmin(principal);
        const filter = {
          ...(query.userId === undefined ? {} : { userId: query.userId }),
          ...(principal.user.role === 'owner' ? {} : { memberOrSelf: principal.user.id }),
          ...(query.state === 'all' ? {} : { liveAt: now }),
        };
        return pageEnvelope(
          await st.listOAuthConnectionsPage(filter, pageArgs(query, USER_CURSOR_KEY)),
          query,
          connectionKey,
          connectionView,
          USER_CURSOR_KEY,
        );
      },
    }),
    route({
      method: 'delete',
      path: '/connections/:id',
      id: 'revokeConnection',
      summary: "Disconnect a user's connected app",
      access: 'owner or admin (owner for owners and admins)',
      status: 204,
      params: S.idParams,
      async handle({ principal, params, now, audited, storage: st }) {
        requireAdmin(principal);
        const row = await st.getOAuthConnection(params.id);
        if (row === undefined) throw notFound('connection');
        const target = await loadUser(row.userId);
        if (!mayManageTokens(principal, target)) {
          throw forbidden('Only an owner disconnects the apps of owners and admins.');
        }
        await st.revokeOAuthConnection(row.id, 'admin', now, audited('oauth.connection.revoke', row.id));
        return undefined;
      },
    }),
    route({
      method: 'get',
      path: '/oauth/clients',
      id: 'listOAuthClients',
      summary:
        'List OAuth clients (registered, and client metadata documents seen at consent) with their live connections',
      description:
        'Always a page (default 50, at most 200) ordered by client id. A client name and redirect URIs are what the client said about itself: untrusted text. Never a client secret or its hash.',
      access: 'owner or admin',
      status: 200,
      query: S.oauthClientQuery,
      response: S.listOf(S.oauthClientView),
      async handle({ principal, query, now, storage: st }) {
        requireAdmin(principal);
        return pageEnvelope(
          await st.listOAuthClientsPage(
            {
              ...(query.kind === undefined ? {} : { kind: query.kind }),
              ...(query.state === 'pending' ? { pending: true } : {}),
            },
            now,
            pageArgs(query, CLIENT_CURSOR_KEY),
          ),
          query,
          (r) => r.id,
          clientView,
          CLIENT_CURSOR_KEY,
        );
      },
    }),
    route({
      method: 'delete',
      path: '/oauth/clients',
      id: 'deleteOAuthClient',
      summary: 'Delete an OAuth client and every connection made through it',
      description:
        'The client id goes in the query (`?id=`), because a client metadata document URL is not one path segment. Every connection of the client, whoever holds it, ends at once. A registered client must register again; a client metadata document is read again at the next consent.',
      access: 'owner',
      reauth: true,
      recentAuth: true,
      status: 204,
      query: S.oauthClientDelete,
      async handle({ principal, query, audited, storage: st }) {
        requireOwner(principal);
        const client = await st.getOAuthClient(query.id);
        if (client === undefined) throw notFound('client');
        await st.deleteOAuthClient(client.id, audited('oauth.client.delete', client.id));
        return undefined;
      },
    }),
    route({
      method: 'post',
      path: '/oauth/clients/approve',
      id: 'approveOAuthClient',
      summary: 'Approve a dynamically registered client, so people can connect it',
      description:
        'A client registered at `/oauth/register` starts pending: its consent page says it awaits approval and never redirects. Approving it lets anyone signed in here consent to it; its name and redirect URIs remain its own claims. A client metadata document needs no approval. Approving twice keeps the first time.',
      access: 'owner',
      reauth: true,
      recentAuth: true,
      status: 204,
      query: S.oauthClientDelete,
      async handle({ principal, query, now, audited, storage: st }) {
        requireOwner(principal);
        const client = await st.getOAuthClient(query.id);
        // Only a registered client is ever pending; a client metadata document looks like no client here.
        if (client === undefined || client.kind !== 'dcr') throw notFound('client');
        await st.approveOAuthClient(client.id, now, audited('oauth.client.approve', client.id));
        return undefined;
      },
    }),
    route({
      method: 'get',
      path: '/oauth/settings',
      id: 'getOAuthSettings',
      summary: 'Read the OAuth settings: the configuration (read-only) and the dynamic registration switch',
      access: 'owner or admin',
      status: 200,
      response: S.oauthSettingsView,
      async handle({ principal, storage: st }) {
        requireAdmin(principal);
        return oauthSettings(st);
      },
    }),
    route({
      method: 'put',
      path: '/oauth/settings',
      id: 'updateOAuthSettings',
      summary: 'Open or close dynamic client registration (`/oauth/register`)',
      description:
        'Closed by default. Closing it stops new registrations; clients registered already keep working until deleted.',
      access: 'owner',
      reauth: true,
      recentAuth: true,
      status: 200,
      body: S.oauthSettingsUpdate,
      response: S.oauthSettingsView,
      async handle({ principal, body, audited, storage: st }) {
        requireOwner(principal);
        await st.setSetting(
          OAUTH_DCR_SETTING,
          body.dcr ? 'on' : 'off',
          audited(body.dcr ? 'oauth.dcr.enable' : 'oauth.dcr.disable', OAUTH_DCR_SETTING),
        );
        return oauthSettings(st);
      },
    }),
  );

  // ================= app
  routes.push(...monitorRoutes<AnyRoute>(deps, { route, requireAdmin }));

  const app = new Hono<AppEnv>();
  const openapi = buildOpenApi([...routes, BOOTSTRAP_ROUTE_DOC]);
  documents.set(app, openapi);

  app.use('*', async (c, next) => {
    // An in-process call from the panel (see `callAdminApi`): the principal comes from the registry of calls, never from
    // a header or a cookie. A request over HTTP is not in it.
    const internal = internalCalls.get(c.req.raw);
    if (internal !== undefined) {
      c.set('principal', internal.principal);
      c.set('requestId', internal.requestId);
      c.set('clientAddress', internal.clientAddress);
      if (internal.changeRuntime !== undefined) c.set('changeRuntime', internal.changeRuntime);
    }
    await next();
    c.header('Cache-Control', 'no-store');
  });

  app.get('/openapi.json', (c) => {
    if (c.get('principal') === undefined) {
      throw new AdminError(401, AdminCode.Unauthenticated, 'A device token is required.');
    }
    return c.json(openapi);
  });

  for (const r of routes) {
    const def = r as unknown as RouteDef<Record<string, string>, Record<string, unknown>, unknown>;
    app.on(def.method.toUpperCase(), def.path, async (c) => {
      const principal = c.get('principal') as Principal | undefined;
      if (principal === undefined) {
        throw new AdminError(401, AdminCode.Unauthenticated, 'A device token is required.');
      }
      const audience = def.audience ?? 'admin';
      if (principal.via === 'token') {
        // Defence in depth: the middleware already refuses other scopes; an admin route never serves an `mcp` token.
        if (principal.token.scope !== 'admin') {
          throw new AdminError(401, AdminCode.Unauthenticated, 'A device token is required.');
        }
        // The self-service routes are for people in the panel: a device token never reaches them (ADR-0017).
        if (audience === 'me') throw forbidden('This is for a signed-in panel session, not a device token.');
      } else if (audience === 'admin' && principal.user.role === 'member') {
        // A member's session reaches the self-service routes only.
        throw forbidden('This needs the owner or admin role.');
      }
      const params = def.params ? parseWith(def.params, c.req.param(), 'path') : {};
      const query = def.query ? parseWith(def.query, c.req.query(), 'query') : {};
      let body: unknown;
      let fields: string[] = [];
      if (def.body !== undefined) {
        const text = await c.req.text();
        if (text.length > MAX_BODY_CHARS) throw invalid('The body is too large.');
        let json: unknown;
        if (text.trim() === '') {
          if (def.bodyOptional !== true) throw invalid('A JSON body is required.');
        } else {
          try {
            json = JSON.parse(text);
          } catch {
            throw invalid('The body is not valid JSON.');
          }
          rejectSecretFields(json);
          if (json === null || typeof json !== 'object' || Array.isArray(json)) {
            throw invalid('The body must be a JSON object.');
          }
        }
        fields = fieldNames(json);
        body = json === undefined ? undefined : parseWith(def.body, json, 'body');
      }
      const requestId = c.get('requestId');
      const now = clock.now();
      const needsRecent =
        typeof def.recentAuth === 'function' ? def.recentAuth(body as never) : def.recentAuth === true;
      if (needsRecent) requireRecentSession(principal, now);
      const result = await def.handle({
        deps,
        storage,
        principal,
        requestId,
        now,
        params,
        query,
        body,
        changeRuntime: c.get('changeRuntime'),
        fields,
        audited: (name, target, extra = {}) => ({
          audit: {
            at: now,
            requestId,
            userId: principal.user.id,
            tokenId: principal.via === 'token' ? principal.token.id : null,
            sessionId: principal.via === 'session' ? principal.session.id : null,
            workspaceId: null,
            scopes: [],
            action: 'admin',
            name,
            target,
            argNames: fields,
            upstreamRequests: 0,
            durationMs: 0,
            outcome: 'ok',
            keyFingerprint: null,
            ...extra,
          },
        }),
      });
      if (def.status === 204) return c.body(null, 204);
      return c.json(result as object, def.status);
    });
  }

  app.all('*', () => {
    throw notFound('admin endpoint');
  });

  app.onError((error, c) => {
    const e = toAdminError(error);
    if (e.status >= 500) {
      deps.logger.error('admin request failed', {
        requestId: c.get('requestId'),
        error: error instanceof Error ? error.name : 'unknown',
      });
    }
    return c.json({ error: { code: e.code, message: e.message } }, e.status);
  });

  return app;
}

function parseWith<T>(schema: z.ZodType<T>, data: unknown, where: string): T {
  const parsed = schema.safeParse(data);
  if (!parsed.success) throw fromZod(parsed.error, where);
  return parsed.data;
}
