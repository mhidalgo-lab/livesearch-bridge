// SPDX-License-Identifier: Apache-2.0
// The storage contract of the team server (ADR-0015). Web runtime only (ADR-0004): the SQLite adapter (Node) and the
// D1 adapter (phase 4) supply a `SqlDriver`; everything else is shared. Times are epoch milliseconds (UTC).

import type { ChangeRecord, ClaimInput, ClaimResult } from '@livesearch-bridge/core';
import type { MonitorStore } from './monitor-store.ts';

/** A value a driver can bind or return. Booleans are stored as 0/1, JSON as text. */
export type SqlValue = string | number | null | Uint8Array;

export interface SqlStatement {
  readonly sql: string;
  readonly params?: readonly SqlValue[];
}

export interface RunResult {
  readonly changes: number;
  readonly lastRowId: number | null;
}

/**
 * The few operations every SQLite host offers. Async, because D1 is. `batch` runs every statement in one
 * transaction (all or nothing), which is the only transaction primitive D1 has, so the storage code relies on
 * nothing else.
 */
export interface SqlDriver {
  all<T = Record<string, SqlValue>>(statement: SqlStatement): Promise<T[]>;
  run(statement: SqlStatement): Promise<RunResult>;
  batch(statements: readonly SqlStatement[]): Promise<RunResult[]>;
  close(): Promise<void>;
}

export type Role = 'owner' | 'admin' | 'member';
export const ROLES: readonly Role[] = Object.freeze(['owner', 'admin', 'member']);

export interface UserRow {
  readonly id: string;
  /** Unique, lower case; optional until phase 5 sign-in. */
  readonly email: string | null;
  readonly name: string;
  readonly role: Role;
  readonly disabledAt: number | null;
  readonly createdAt: number;
}

/** A sign-in subject (ADR-0017): the pair (provider, subject) of an identity provider, bound to one user. */
export interface IdentityRow {
  readonly id: string;
  readonly userId: string;
  readonly provider: string;
  readonly subject: string;
  readonly createdAt: number;
}

/** `admin-key-pair` (ADR-0020) holds an admin API key and private key as one sealed value; it has a `gateway`. */
export type CredentialKind = 'storefront-key' | 'admin-key-pair';
export type AdminGateway = 'production' | 'sandbox';
export type CredentialStatus = 'unknown' | 'ok' | 'failed';

export interface CredentialRow {
  readonly id: string;
  /** Unique label, our own text (same pattern as scope names). */
  readonly name: string;
  readonly kind: CredentialKind;
  /** Which gateway an `admin-key-pair` belongs to; null (or absent) for a storefront key. */
  readonly gateway?: AdminGateway | null;
  /** Sealed secret (`v1.{kid}.{nonce}.{ciphertext}`), see packages/auth seal.ts. Never logged or returned by the API. */
  readonly sealed: string;
  /** The last four characters (`Secret.hint()`), for lists. */
  readonly hint: string;
  readonly status: CredentialStatus;
  /** Our own explanation code for the last check (e.g. `LB_UPSTREAM_AUTH`), never upstream text. */
  readonly statusCode: string | null;
  readonly checkedAt: number | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface ScopeRow {
  readonly id: string;
  /** Unique; `isScopeName` pattern from core. */
  readonly name: string;
  /**
   * The scope without its key or credential id, as JSON: a core `RawScope` minus `apiKey` (ADR-0011, ADR-0013).
   * Validated with core's scope rules when written.
   */
  readonly config: string;
  /** The credential holding its key; null for scopes that need none (public Commerce Optimizer views). */
  readonly credentialId: string | null;
  /** The `admin-key-pair` credential of this scope (ADR-0020), or null/absent. Never a Commerce Optimizer scope. */
  readonly adminCredentialId?: string | null;
  /**
   * "Allow writes" (ADR-0021), set by an owner only; false/absent by default. It means something only while the scope
   * has an admin credential, and detaching that credential clears it.
   */
  readonly adminWrites?: boolean;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export type WorkspaceMode = 'stored' | 'pass-through';

/** `off`: nothing is written; `requester`: the person who asked may approve; `second-person`: somebody else must. */
export type WritePolicy = 'off' | 'requester' | 'requester-prompt' | 'second-person';
export const WRITE_POLICIES: readonly WritePolicy[] = Object.freeze([
  'off',
  'requester',
  'requester-prompt',
  'second-person',
]);

/**
 * What a caller checked before a change, repeated in SQL so a concurrent change of an owner-only setting cannot slip
 * past the check: when the row no longer matches, nothing is written and `StorageGuardError` is thrown.
 */
export interface WorkspaceExpectation {
  readonly groups: readonly string[];
  readonly writePolicy: WritePolicy;
}

/** The changes of these workspaces that target these scopes: what one person may see (ADR-0021). */
export interface ChangeVisibility {
  readonly workspaceId: string;
  readonly scopeName: string;
}

export interface WorkspaceRow {
  readonly id: string;
  /** Unique, URL-safe (`/mcp/{name}`): the scope-name pattern. */
  readonly name: string;
  readonly mode: WorkspaceMode;
  /** Tool groups served (core `ToolGroup` names). */
  readonly groups: readonly string[];
  /** Optional allow-list of tool names; null = every tool of the groups. */
  readonly tools: readonly string[] | null;
  readonly callBudget: number;
  /** Upstream requests per UTC day for the whole workspace; null = no quota. */
  readonly dailyQuota: number | null;
  /** Default scope name; null = first scope by name. Ignored in pass-through mode. */
  readonly defaultScope: string | null;
  /** Members may add personal scopes with their own keys here (ADR-0018). Only meaningful in `stored` mode. */
  readonly memberScopes: boolean;
  /** Who approves writes here (ADR-0021), set by an owner only; absent means `off`. */
  readonly writePolicy?: WritePolicy;
  readonly disabledAt: number | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

/**
 * A scope a member brought with their own storefront key (ADR-0018): usable only by that user, in workspaces that
 * allow it. The key is sealed with the key ring, kind `member-scope`, bound to this row's id.
 */
export interface MemberScopeRow {
  readonly id: string;
  readonly userId: string;
  /** Unique per user; the scope-name pattern. */
  readonly name: string;
  /** The scope without its key, as JSON (same rules as `ScopeRow.config`). Never optimizer: those need no key. */
  readonly config: string;
  /** `v1.{kid}.{nonce}.{ciphertext}`. Never returned by the admin API. */
  readonly sealed: string;
  /** The last four characters of the key. */
  readonly hint: string;
  readonly status: CredentialStatus;
  readonly statusCode: string | null;
  readonly checkedAt: number | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface GrantRow {
  readonly id: string;
  readonly workspaceId: string;
  readonly userId: string;
  /** Narrowing (ADR-0014); null = as the workspace. Scope names. */
  readonly scopes: readonly string[] | null;
  readonly groups: readonly string[] | null;
  readonly tools: readonly string[] | null;
  readonly callBudget: number | null;
  readonly createdAt: number;
  /** Upstream requests per UTC day for this grant (ADR-0026); absent or null = none. */
  readonly dailyQuota?: number | null;
}

/** What a device token may reach: `/mcp/*` (`mcp`) or `/admin/*` (`admin`, owners and admins only). ADR-0014. */
export type TokenScope = 'mcp' | 'admin';
export const TOKEN_SCOPES: readonly TokenScope[] = Object.freeze(['mcp', 'admin']);

export interface DeviceTokenRow {
  readonly id: string;
  readonly userId: string;
  readonly name: string;
  readonly scope: TokenScope;
  /** Public, unique, 8 base32 characters. */
  readonly prefix: string;
  /** SHA-256 of the whole token, lower-case hex. */
  readonly hash: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly lastUsedAt: number | null;
  readonly revokedAt: number | null;
  /**
   * Whose authority it carries: its user, when they or an owner issued it (decided then, so it survives a later change of
   * the issuer); otherwise the issuer, and then it never carries `admin` or `writes`. Null or absent: before 0.8.
   */
  readonly issuedBy?: string | null | undefined;
}

/** A browser session (ADR-0017). The cookie secret is never stored: only its SHA-256, lower-case hex. */
export interface SessionRow {
  readonly id: string;
  readonly userId: string;
  /** SHA-256 of the cookie secret, lower-case hex. Never returned by the admin API. */
  readonly hash: string;
  /** The per-session CSRF synchronizer secret. Only the session's own pages get it. */
  readonly csrf: string;
  /** The provider the person signed in with: `google`, `github`, `cf-access`, `oidc` or `token`. */
  readonly provider: string;
  readonly createdAt: number;
  readonly lastSeenAt: number;
  /** The last real authentication (sign-in or re-authentication). */
  readonly authAt: number;
  readonly expiresAt: number;
  readonly revokedAt: number | null;
  /** For a `token` session, the device token it was minted from: it ends when that token is revoked or expires. */
  readonly tokenId: string | null;
}

/** A sign-in in flight (ADR-0017). Consumed once by the callback. */
export interface LoginTransactionRow {
  /** SHA-256 of `state`, lower-case hex. */
  readonly stateHash: string;
  readonly provider: string;
  /** The PKCE verifier and the nonce, sealed with the key ring (kind `login`). */
  readonly sealed: string;
  /** SHA-256 of the binding cookie's value. */
  readonly bindingHash: string;
  /** A same-origin path to return to after sign-in. */
  readonly next: string;
  /** SHA-256 of the setup code the sign-in carries, if any. */
  readonly setupHash: string | null;
  /** The user being re-authenticated, if this is a re-authentication. */
  readonly reauthUserId: string | null;
  readonly createdAt: number;
  readonly expiresAt: number;
}

/** A one-time code that binds an identity to an owner or admin (ADR-0017). Only its SHA-256 is stored. */
export interface SetupCodeRow {
  readonly id: string;
  readonly hash: string;
  /** The user the code binds; null = the first owner (no users yet) or the only owner without an identity. */
  readonly userId: string | null;
  readonly createdBy: string | null;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly usedAt: number | null;
}

// ---- OAuth (ADR-0019) ----------------------------------------------------------------------------------------

/** How a client got its id: a client ID metadata document URL (`cimd`) or dynamic registration (`dcr`). */
export type OAuthClientKind = 'cimd' | 'dcr';
export const OAUTH_CLIENT_KINDS: readonly OAuthClientKind[] = Object.freeze(['cimd', 'dcr']);
export type OAuthAuthMethod = 'none' | 'client_secret_basic' | 'client_secret_post';
export const OAUTH_AUTH_METHODS: readonly OAuthAuthMethod[] = Object.freeze([
  'none',
  'client_secret_basic',
  'client_secret_post',
]);

/** An OAuth client. A CIMD row is a cache of the document, upserted at consent; a DCR row is the registration. */
export interface OAuthClientRow {
  /** The CIMD URL, or `lbc_…` for a registered client. */
  readonly id: string;
  readonly kind: OAuthClientKind;
  /** The client's own name: untrusted text, escaped wherever it is shown. */
  readonly name: string | null;
  readonly redirectUris: readonly string[];
  readonly authMethod: OAuthAuthMethod;
  /** SHA-256 of a confidential DCR client's secret, lower-case hex; null for public clients. */
  readonly secretHash: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  /** When a connection was last created for it (a code exchange); null if never. */
  readonly lastUsedAt: number | null;
  /** The grant types it may use; without `refresh_token` no refresh token is issued to it. */
  readonly grantTypes: readonly OAuthGrantTypeName[];
  /** DCR: when an owner approved it (nobody can consent to a client before); null while pending. CIMD: unused. */
  readonly approvedAt: number | null;
}

export type OAuthGrantTypeName = 'authorization_code' | 'refresh_token';

/** An authorization code (ADR-0019): only its SHA-256 is stored; consumed once. */
/** 0: no writes. 1: the app may propose changes. 2: it may also approve them (`requester-prompt`). */
export type WritesConsent = 0 | 1 | 2;

export interface OAuthCodeRow {
  /** SHA-256 of the code, lower-case hex. */
  readonly hash: string;
  readonly clientId: string;
  readonly userId: string;
  readonly workspaceId: string;
  /** The exact redirect URI of the authorization request. */
  readonly redirectUri: string;
  /** The canonical resource (`{issuer}/mcp/{name}`). */
  readonly resource: string;
  /** The PKCE S256 code challenge. */
  readonly challenge: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly writesConsent?: WritesConsent;
  readonly adminWithheld?: boolean;
}

/** Why a connection ended. Our own codes. */
export type OAuthRevokedReason =
  | 'replaced'
  | 'user'
  | 'admin'
  | 'client'
  | 'code-reuse'
  | 'refresh-reuse'
  | 'user-disabled'
  | 'privileged-grant';

/** A connected app ("device"): one per (user, client, workspace) while live (ADR-0019). */
export interface OAuthConnectionRow {
  readonly id: string;
  readonly userId: string;
  readonly clientId: string;
  readonly workspaceId: string;
  /** The client's name at consent time (untrusted text). */
  readonly clientName: string | null;
  readonly createdAt: number;
  readonly lastUsedAt: number | null;
  /** Absolute end: creation + 90 days. A refresh never extends it. */
  readonly expiresAt: number;
  readonly revokedAt: number | null;
  readonly revokedReason: OAuthRevokedReason | null;
  /** SHA-256 of the code it was issued from, to revoke it when that code is presented again. */
  readonly codeHash: string | null;
  /** The writes the person consented to (ADR-0021); absent: none. */
  readonly writesConsent?: WritesConsent;
  /** The admin group is left out of this connection. */
  readonly adminWithheld?: boolean;
}

export type OAuthTokenKind = 'access' | 'refresh';

/** An access or refresh token of a connection. Only the prefix and the SHA-256 of the whole token are stored. */
export interface OAuthTokenRow {
  readonly id: string;
  readonly connectionId: string;
  readonly kind: OAuthTokenKind;
  /** Public, unique across both kinds, 8 base32 characters. */
  readonly prefix: string;
  /** SHA-256 of the whole token, lower-case hex. */
  readonly hash: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  /** Refresh tokens: when it was used (and replaced); null while unused. */
  readonly rotatedAt: number | null;
  /** Refresh tokens: the id of the refresh token that replaced it. */
  readonly replacedBy: string | null;
  readonly revokedAt: number | null;
  /** Refresh tokens: the refresh token of the one pair minted by a replay inside the reuse grace; null if none. */
  readonly graceBy: string | null;
}

/** A connection with the names an admin list shows (one joined query). */
export interface OAuthConnectionListRow extends OAuthConnectionRow {
  readonly userName: string;
  readonly userEmail: string | null;
  readonly userRole: Role;
  readonly workspaceName: string;
  readonly clientKind: OAuthClientKind;
}

/** A client with the number of its live connections at the time of the read. */
export interface OAuthClientListRow extends OAuthClientRow {
  readonly liveConnections: number;
}

/** A code exchange (ADR-0019): replace the same (user, client, workspace), create the connection and its tokens. */
export interface OAuthExchangeInput {
  readonly connection: OAuthConnectionRow;
  readonly access: OAuthTokenRow;
  /** Absent for a client registered without the `refresh_token` grant. */
  readonly refresh?: OAuthTokenRow;
  /** Most live connections a user may hold after this one is created (10). */
  readonly cap: number;
  readonly now: number;
  readonly audit: NewAuditRow;
}

/** Why an exchange wrote nothing: the cap, or the user is missing or disabled. */
export type OAuthExchangeResult =
  { readonly ok: true } | { readonly ok: false; readonly reason: 'cap' | 'user' };

/** A refresh: the used refresh token is marked rotated and replaced by `refresh`, with a new `access`. */
export interface OAuthRotateInput {
  readonly refreshId: string;
  readonly access: OAuthTokenRow;
  readonly refresh: OAuthTokenRow;
  readonly now: number;
}

/** What `purgeAuthState` deleted of the OAuth state. */
export interface OAuthPurgeCounts {
  readonly oauthCodes: number;
  readonly oauthTokens: number;
  readonly oauthConnections: number;
  readonly oauthClients: number;
}

export type AuditAction = 'tool' | 'admin' | 'auth';

export interface AuditRow {
  readonly id: number;
  readonly at: number;
  readonly requestId: string;
  readonly userId: string | null;
  readonly tokenId: string | null;
  readonly workspaceId: string | null;
  /** Scope names the call could touch, our own labels. */
  readonly scopes: readonly string[];
  readonly action: AuditAction;
  /** Tool name, or admin action such as `credential.create`. */
  readonly name: string;
  /** Id of the record an admin action changed. */
  readonly target: string | null;
  /** Argument (or body field) names only, never values (P3-08). */
  readonly argNames: readonly string[];
  readonly upstreamRequests: number;
  readonly durationMs: number;
  /** `ok` or an `LB_*` code. */
  readonly outcome: string;
  /** First 8 hex characters of a pass-through key fingerprint; null otherwise. */
  readonly keyFingerprint: string | null;
  /** The browser session that made the request, when there was one. */
  readonly sessionId: string | null;
  /** The OAuth connection whose access token made the request (ADR-0019), when there was one. */
  readonly connectionId: string | null;
}

/**
 * An audit row to write. `sessionId` and `connectionId` may be left out (null) by writers that have no session or
 * OAuth connection.
 */
export type NewAuditRow = Omit<AuditRow, 'id' | 'sessionId' | 'connectionId'> & {
  readonly sessionId?: string | null;
  readonly connectionId?: string | null;
};

export interface AuditQuery {
  readonly userId?: string;
  readonly workspaceId?: string;
  readonly action?: AuditAction;
  /** Exact `name`: a tool name for `action: 'tool'`, an admin action otherwise. */
  readonly name?: string;
  /**
   * `name` starts with this (for example `oauth.` for every OAuth action). Names are printable ASCII without `~`, so the
   * range `[prefix, prefix + DEL)` holds exactly them and the `audit_name` index serves it.
   */
  readonly namePrefix?: string;
  /** Exact outcome: `ok` or an `LB_*` code. */
  readonly outcome?: string;
  /** Only rows whose outcome is not `ok`. Combined with `outcome`, both must hold. */
  readonly errorsOnly?: boolean;
  readonly since?: number;
  readonly until?: number;
  /** Rows with id below this (paging backwards); newest first. */
  readonly beforeId?: number;
  /** Default 100, at most 1000. */
  readonly limit?: number;
}

/** Everything the access resolver needs, loaded in one round trip (ADR-0014). */
export interface AccessRows {
  readonly user: UserRow;
  readonly workspace: WorkspaceRow;
  readonly grant: GrantRow;
  /** The workspace's scopes (all of them; the resolver narrows). */
  readonly scopes: readonly ScopeRow[];
  /** Credentials of those scopes, by id. */
  readonly credentials: readonly CredentialRow[];
  /** The user's own personal scopes; loaded only when the workspace is `stored` and allows them (ADR-0018). */
  readonly memberScopes: readonly MemberScopeRow[];
}

/** What a finished tool call adds to the day's counters of its workspace. */
export interface ToolCallUsage {
  readonly workspaceId: string;
  readonly day: string;
  readonly calls: number;
  readonly upstreamRequests: number;
  /**
   * The same call in the caller's own counters (ADR-0026). `upstreamRequests` is 0 when the attempts were already
   * counted one by one by `takeQuotas`.
   */
  readonly grant?: { readonly userId: string; readonly upstreamRequests: number };
}

/** One user's calls and upstream requests in one workspace on one day. */
export interface GrantUsageRow {
  readonly workspaceId: string;
  readonly userId: string;
  readonly userName: string;
  /** `YYYY-MM-DD`, UTC. */
  readonly day: string;
  readonly calls: number;
  readonly upstreamRequests: number;
}

export interface DailyUsage {
  readonly workspaceId: string;
  /** `YYYY-MM-DD`, UTC. */
  readonly day: string;
  readonly calls: number;
  readonly upstreamRequests: number;
}

/** Calls and upstream requests of one tool in one workspace on one day. */
export interface ToolUsageRow {
  readonly workspaceId: string;
  /** `YYYY-MM-DD`, UTC. */
  readonly day: string;
  readonly tool: string;
  readonly calls: number;
  readonly upstreamRequests: number;
}

/** A range of days (inclusive, `YYYY-MM-DD`), optionally of one workspace. */
export interface UsageRange {
  readonly workspaceId?: string;
  readonly fromDay: string;
  readonly toDay: string;
}

/** A change and the audit row that records it, written together (ADR-0015: the audit row goes first). */
export interface Audited {
  readonly audit: NewAuditRow;
}

/**
 * Makes a user change refuse, in SQL and in the same batch as the audit row, when it would leave the server
 * without an enabled owner (ADR-0014). Refusal throws `StorageGuardError`. Demoting to member or disabling a user
 * also revokes the user's admin-scope tokens in that batch. Disabling a user, or changing the role to `admin` or
 * `member`, also revokes the user's sessions in that batch (ADR-0017). Disabling a user also revokes their OAuth
 * connections and tokens in that batch (ADR-0019); a role change does not.
 */
export interface KeepOwner {
  readonly keepOwner?: boolean;
  /** Change only while the user still has this role (the caller's authorization check cannot be raced). */
  readonly expectRole?: Role;
}

/**
 * A bootstrap: the first owner, a workspace, the owner's grant, tokens and their audit rows, written in one batch
 * only if no user exists.
 */
export interface BootstrapInput {
  readonly user: UserRow;
  readonly workspace: WorkspaceRow;
  readonly grant: GrantRow;
  readonly tokens: readonly DeviceTokenRow[];
  readonly audits: readonly NewAuditRow[];
}

/**
 * Scopes and credentials of one config import (ADR-0026), written in one batch with their audit rows: all or nothing.
 * A name that appeared meanwhile rolls the batch back (`StorageConflictError`).
 */
export interface ScopeImportInput {
  readonly newCredentials: readonly CredentialRow[];
  /** Replaced keys: `sealed`, `hint`, `gateway` and `updatedAt` are written and the check status is reset. */
  readonly changedCredentials: readonly CredentialRow[];
  readonly newScopes: readonly ScopeRow[];
  /**
   * Replaced scopes: everything but the id, the name and `createdAt` is written. `expect` is the scope as it was read;
   * when it is no longer so (writes turned off, a credential detached), the whole batch rolls back.
   */
  readonly changedScopes: readonly { readonly row: ScopeRow; readonly expect: ScopeRow }[];
  readonly audits: readonly NewAuditRow[];
}

/**
 * A moved database (ADR-0016): everything `admin export` carries, written in one batch only if no user exists. Rows
 * are inserted in dependency order; a duplicate id, name or token prefix inside the input rolls the whole batch back
 * (`StorageConflictError`).
 */
export interface ImportInput {
  /** A random id that marks this attempt's claim on the empty database inside the batch. */
  readonly claim: string;
  readonly users: readonly UserRow[];
  readonly credentials: readonly CredentialRow[];
  readonly scopes: readonly ScopeRow[];
  readonly memberScopes: readonly MemberScopeRow[];
  readonly workspaces: ReadonlyArray<{ readonly row: WorkspaceRow; readonly scopeIds: readonly string[] }>;
  readonly grants: readonly GrantRow[];
  readonly tokens: readonly DeviceTokenRow[];
  /** Sign-in identities of the users (never sessions, login transactions or setup codes). */
  readonly identities: readonly IdentityRow[];
  readonly audits: readonly NewAuditRow[];
}

export interface ConsumeSetupCodeInput {
  readonly hash: string;
  readonly now: number;
  readonly identity: IdentityRow;
  /** The first owner to create (its id is `identity.userId`). Allowed only while the database has no user. */
  readonly newUser?: UserRow;
  /** Without `newUser`, the identity binds to the existing user `identity.userId` (an enabled owner or admin). */
  readonly audit: NewAuditRow;
}

export type SealedKind = 'storefront-key' | 'admin-key-pair' | 'member-scope' | 'monitor-webhook';

/** A stored sealed value with the id of its record (credentials and personal scopes share one id space). */
export interface SealedRow {
  readonly id: string;
  readonly sealed: string;
  readonly kind?: SealedKind;
}

/** One page of sessions: the last row of the previous page (keyset), and the page size (default 50, at most 200). */
export interface SessionPage {
  readonly after?: { readonly createdAt: number; readonly id: string };
  readonly limit?: number;
}

/**
 * One page of a list, by keyset (the unique key of the list's order, not an offset): rows after `after` (ascending), or
 * the rows just before `before` (still returned in ascending order). Default 50, at most 200. One bounded query: the
 * cost of a page does not grow with the table.
 */
export interface KeysetPage {
  readonly after?: string;
  readonly before?: string;
  readonly limit?: number;
}

export const PAGE_DEFAULT = 50;
export const PAGE_MAX = 200;

/** The page key of a user: users are listed by `(created_at, id)`, and the key joins both as `{createdAt}:{id}`. */
export const userPageKey = (u: { readonly createdAt: number; readonly id: string }): string =>
  `${u.createdAt}:${u.id}`;

/** A page of rows in ascending key order; `more` tells whether rows remain in the direction the page was read. */
export interface PageResult<T> {
  readonly items: T[];
  readonly more: boolean;
}

/** A grant with the names of its user and workspace (one joined query, no lookups per row). */
export interface GrantListRow extends GrantRow {
  readonly userName: string;
  readonly workspaceName: string;
}

/** A device token with its user's name and role. */
export interface TokenListRow extends DeviceTokenRow {
  readonly userName: string;
  readonly userRole: Role;
}

/**
 * The team server's storage. Every method is one round trip unless it says otherwise. Writes that change
 * configuration take the audit row and write both in one batch. Not found reads return `undefined`; unique
 * violations throw `StorageConflictError`.
 */
/** A record of an MCP task (ADR-0025). Every change after creation is a compare-and-swap on `status = 'working'`. */
export interface TaskRow {
  readonly id: string;
  readonly userId: string;
  readonly workspaceId: string;
  /** Who may read it: user, workspace and credential. */
  readonly principal: string;
  readonly tool: string;
  /** JSON array of `name:fingerprint` of the scopes the call reads. */
  readonly scopes: string;
  readonly status: 'working' | 'completed' | 'failed' | 'cancelled';
  /** Upstream attempts started. */
  readonly progress: number;
  /** JSON of the tool result of a completed task. */
  readonly result: string | null;
  /** Why a task failed, in our own words. */
  readonly message: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  /** A working task not renewed by then is reported as failed. */
  readonly leaseUntil: number;
  readonly expiresAt: number;
}

export interface TaskStorage {
  /** Stores a new task unless the user already has `maxRunning` working or `maxKept` unexpired ones. */
  create(row: TaskRow, limits: { maxRunning: number; maxKept: number }): Promise<boolean>;
  /** An unexpired task of this principal; a working one past its lease is first marked failed with `lostMessage`. */
  get(id: string, principal: string, now: number, lostMessage: string): Promise<TaskRow | undefined>;
  /** Renews the lease of a working task (and counts `attempts`); false: it is no longer working. */
  renew(id: string, now: number, leaseUntil: number, attempts: number): Promise<boolean>;
  /** Ends a working task within its lease; false: nothing changes. */
  settle(
    id: string,
    end: { status: 'completed' | 'failed'; result: string | null; message: string | null; now: number },
  ): Promise<boolean>;
  /** Cancels a working task of this principal; false: nothing was working. */
  cancel(id: string, principal: string, now: number): Promise<boolean>;
  /** Deletes at most `limit` expired tasks. */
  purge(now: number, limit?: number): Promise<number>;
}

export interface Storage {
  /** MCP tasks (ADR-0025). */
  readonly tasks: TaskStorage;

  /** Search quality monitors (ADR-0022). */
  readonly monitors: MonitorStore;
  /** Applies pending migrations (forward only) and returns the schema version. */
  migrate(): Promise<number>;
  schemaVersion(): Promise<number>;
  /** Cheap liveness query for `/readyz`. */
  ping(): Promise<void>;
  close(): Promise<void>;

  getSetting(key: string): Promise<string | undefined>;
  /** With `a`, the audit row is written first, in the same batch (an owner's switch such as `oauth.dcr`). */
  setSetting(key: string, value: string, a?: Audited): Promise<void>;

  // users
  createUser(user: UserRow, a: Audited): Promise<void>;
  updateUser(
    id: string,
    patch: Partial<Pick<UserRow, 'name' | 'email' | 'role' | 'disabledAt'>>,
    a: Audited,
    /** `unmanaged`: only while no grant of the user names `writes` or `admin` (ADR-0021). */
    options?: KeepOwner & { readonly unmanaged?: boolean },
  ): Promise<void>;
  deleteUser(id: string, a: Audited, options?: KeepOwner): Promise<void>;
  getUser(id: string): Promise<UserRow | undefined>;
  /** The users among these ids, in one query. */
  getUsers(ids: readonly string[]): Promise<UserRow[]>;
  /** True when a grant of the user names `writes` or `admin`: only an owner manages them (ADR-0021). */
  holdsManagedGrant(userId: string): Promise<boolean>;
  /** `loadAccess` of many (user, workspace) pairs in one query. */
  loadAccessPairs(
    pairs: readonly { readonly userId: string; readonly workspaceId: string }[],
  ): Promise<AccessRows[]>;
  listUsers(): Promise<UserRow[]>;
  /** A page of users ordered by id. */
  listUsersPage(page?: KeysetPage): Promise<PageResult<UserRow>>;
  /** Lookup by lower-case email (sign-in). */
  findUserByEmail(email: string): Promise<UserRow | undefined>;
  /** Enabled (not disabled) owners, for the last-owner guard. */
  countOwners(): Promise<number>;
  /** Enabled owners and admins that hold no identity for `provider`, oldest first (setup-code binding). */
  listPrivilegedWithoutIdentity(provider: string): Promise<UserRow[]>;

  // credentials
  createCredential(row: CredentialRow, a: Audited): Promise<void>;
  /** Replaces the sealed value and hint (a new key), resets the status. */
  updateCredentialSecret(
    id: string,
    sealed: string,
    hint: string,
    now: number,
    a: Audited,
    /** Only for an `admin-key-pair`: the gateway of the new key pair. */
    gateway?: AdminGateway,
  ): Promise<void>;
  /** Records a check result and its audit row in one batch. */
  setCredentialStatus(
    id: string,
    status: CredentialStatus,
    code: string | null,
    at: number,
    a: Audited,
  ): Promise<void>;
  deleteCredential(id: string, a: Audited): Promise<void>;
  getCredential(id: string): Promise<CredentialRow | undefined>;
  getCredentialByName(name: string): Promise<CredentialRow | undefined>;
  listCredentials(): Promise<CredentialRow[]>;
  /** A page of credentials ordered by name. */
  listCredentialsPage(page?: KeysetPage): Promise<PageResult<CredentialRow>>;
  /**
   * A page of sealed values for rotation, ordered by id, after `afterId`: credentials and personal scopes together.
   * `kind` is the AAD kind the value was sealed as; a row without one is a `storefront-key`.
   */
  listSealedPage(afterId: string | null, limit: number): Promise<SealedRow[]>;
  /**
   * Re-sealed values in one batch (credentials and personal scopes, by id); each row only if its sealed value is
   * still `previous` (no lost update). Returns how many were written. With `audit`, its row is the first statement
   * of the same batch.
   */
  resealCredentials(
    rows: ReadonlyArray<{ id: string; previous: string; sealed: string }>,
    audit?: NewAuditRow,
  ): Promise<number>;

  // scopes
  createScope(row: ScopeRow, a: Audited): Promise<void>;
  updateScope(
    id: string,
    patch: Partial<Pick<ScopeRow, 'config' | 'credentialId' | 'adminCredentialId' | 'adminWrites'>>,
    now: number,
    a: Audited,
    /** Only while the scope still has these: what the caller read when it decided who may change it. */
    options?: {
      readonly expect?: {
        readonly credentialId: string | null;
        readonly adminCredentialId: string | null;
        readonly adminWrites: boolean;
      };
    },
  ): Promise<void>;
  /** Also clears `defaultScope` of every workspace that names the scope, in the same batch. */
  deleteScope(id: string, a: Audited): Promise<void>;
  getScope(id: string): Promise<ScopeRow | undefined>;
  getScopeByName(name: string): Promise<ScopeRow | undefined>;
  listScopes(): Promise<ScopeRow[]>;
  /** A page of scopes ordered by name. */
  listScopesPage(page?: KeysetPage): Promise<PageResult<ScopeRow>>;

  // personal scopes (ADR-0018)
  /**
   * With `cap`, the insert (and its audit row) happens only while the user holds fewer than `cap` personal scopes,
   * checked in the same batch (no count-then-insert race); otherwise `StorageGuardError`.
   */
  createMemberScope(row: MemberScopeRow, a: Audited, cap?: number): Promise<void>;
  /**
   * Claims the right to run one check (an upstream probe) of a personal scope or a stored credential: sets
   * `checked_at` to `now` only if it is unset or at least `minIntervalMs` old, in one conditional statement.
   * True when this caller won; parallel callers cannot both win.
   */
  claimCheck(
    kind: 'member-scope' | 'credential',
    id: string,
    now: number,
    minIntervalMs: number,
  ): Promise<boolean>;
  /** Replaces the configuration and resets the check status (the time of the last check stays: it paces probes). */
  updateMemberScopeConfig(id: string, config: string, now: number, a: Audited): Promise<void>;
  /** Replaces the sealed value and hint (a new key), resets the status. */
  updateMemberScopeSecret(id: string, sealed: string, hint: string, now: number, a: Audited): Promise<void>;
  setMemberScopeStatus(
    id: string,
    status: CredentialStatus,
    code: string | null,
    at: number,
    a: Audited,
  ): Promise<void>;
  deleteMemberScope(id: string, a: Audited): Promise<void>;
  getMemberScope(id: string): Promise<MemberScopeRow | undefined>;
  /** One user's personal scopes by name, or every user's (export) by user then name. */
  listMemberScopes(userId?: string): Promise<MemberScopeRow[]>;

  // workspaces
  createWorkspace(row: WorkspaceRow, scopeIds: readonly string[], a: Audited): Promise<void>;
  updateWorkspace(
    id: string,
    patch: Partial<
      Pick<
        WorkspaceRow,
        | 'mode'
        | 'groups'
        | 'tools'
        | 'callBudget'
        | 'dailyQuota'
        | 'defaultScope'
        | 'memberScopes'
        | 'writePolicy'
        | 'disabledAt'
      >
    >,
    now: number,
    a: Audited,
    options?: { readonly expect?: WorkspaceExpectation },
  ): Promise<void>;
  setWorkspaceScopes(
    id: string,
    scopeIds: readonly string[],
    now: number,
    a: Audited,
    options?: { readonly expect?: WorkspaceExpectation },
  ): Promise<void>;
  /** Deletes the workspace with its grants and its changes. */
  deleteWorkspace(
    id: string,
    a: Audited,
    options?: { readonly expect?: WorkspaceExpectation },
  ): Promise<void>;
  getWorkspace(id: string): Promise<WorkspaceRow | undefined>;
  getWorkspaceByName(name: string): Promise<WorkspaceRow | undefined>;
  listWorkspaces(): Promise<WorkspaceRow[]>;
  workspaceScopeIds(id: string): Promise<string[]>;
  /** A page of workspaces ordered by name. */
  listWorkspacesPage(page?: KeysetPage): Promise<PageResult<WorkspaceRow>>;
  /**
   * Scope names of every workspace whose name lies in `from..to` (inclusive), by workspace id, names sorted: the scope
   * names of one page of workspaces in one query (two bound values, whatever the page size).
   */
  workspaceScopeNamesBetween(from: string, to: string): Promise<Record<string, string[]>>;

  // grants
  createGrant(row: GrantRow, a: Audited): Promise<void>;
  updateGrant(
    id: string,
    patch: Partial<Pick<GrantRow, 'scopes' | 'groups' | 'tools' | 'callBudget' | 'dailyQuota'>>,
    a: Audited,
    options?: { readonly expectGroups?: readonly string[] | null },
  ): Promise<void>;
  deleteGrant(id: string, a: Audited): Promise<void>;
  getGrant(id: string): Promise<GrantRow | undefined>;
  listGrants(filter?: { workspaceId?: string; userId?: string }): Promise<GrantRow[]>;
  /** A page of grants ordered by id, with user and workspace names, optionally of one workspace or user. */
  listGrantsPage(
    filter?: { workspaceId?: string; userId?: string },
    page?: KeysetPage,
  ): Promise<PageResult<GrantListRow>>;

  /** One round trip (ADR-0014). Undefined when the user, workspace or grant is missing. Disabled rows are returned
   * as they are: the resolver decides. */
  loadAccess(userId: string, workspaceName: string): Promise<AccessRows | undefined>;
  /** `loadAccess` for every workspace the user has a grant on, by workspace name, at most `limit`: one query. */
  loadAllAccess(userId: string, limit: number): Promise<AccessRows[]>;

  /** The first owner of a new database, atomically. Throws `StorageConflictError` if any user exists. */
  bootstrap(input: BootstrapInput): Promise<void>;
  /**
   * A whole moved database in one batch (one transaction, so all or nothing), only while no user exists. Throws
   * `StorageConflictError` if any user exists or a unique value repeats.
   */
  importAll(input: ImportInput): Promise<void>;
  /** Writes a config import in one batch (ADR-0026). */
  applyScopeImport(input: ScopeImportInput): Promise<void>;

  // device tokens
  /**
   * With `userRole`, writes only while the user still has that role; with `cap`, only while the user holds fewer than
   * `cap` live tokens (both checked in the same batch). Otherwise throws `StorageGuardError`.
   */
  createToken(
    row: DeviceTokenRow,
    a: Audited,
    options?: { readonly userRole?: Role; readonly cap?: number; readonly unmanaged?: boolean },
  ): Promise<void>;
  getToken(id: string): Promise<DeviceTokenRow | undefined>;
  /** The token and its user in one query; undefined if the prefix is unknown. */
  findTokenByPrefix(
    prefix: string,
  ): Promise<{ token: DeviceTokenRow; user: UserRow; issuerTrusted: boolean } | undefined>;
  /** Sets last-used only if it is older than `minIntervalMs` (at most one write a minute per token). */
  touchToken(id: string, now: number, minIntervalMs: number): Promise<void>;
  revokeToken(id: string, now: number, a: Audited): Promise<void>;
  /** Revokes every live token of the user; returns how many. */
  revokeAllTokens(userId: string, now: number, a: Audited): Promise<number>;
  listTokens(userId?: string): Promise<DeviceTokenRow[]>;
  /**
   * A page of device tokens ordered by id, with the user's name and role. `memberOrSelf` limits the list to tokens of
   * members and of that user (what an admin may manage).
   */
  listTokensPage(
    filter?: { userId?: string; memberOrSelf?: string },
    page?: KeysetPage,
  ): Promise<PageResult<TokenListRow>>;
  countLiveTokens(userId: string, now: number): Promise<number>;

  // identities (ADR-0017)
  /** The identity and its user in one query; undefined when the pair is unknown. */
  findIdentity(
    provider: string,
    subject: string,
  ): Promise<{ identity: IdentityRow; user: UserRow } | undefined>;
  getIdentity(id: string): Promise<IdentityRow | undefined>;
  listIdentities(userId: string): Promise<IdentityRow[]>;
  /**
   * Binds an identity to an enabled user and writes the audit row, in one batch. Throws `StorageConflictError` when
   * the pair is taken or the user already has an identity for the provider, and `StorageGuardError` when the user is
   * missing or disabled.
   */
  bindIdentity(row: IdentityRow, a: Audited): Promise<void>;
  /** Creates a user and binds their first identity, with the audit row, in one batch (auto-provisioning). */
  provisionUser(user: UserRow, identity: IdentityRow, a: Audited): Promise<void>;
  deleteIdentity(id: string, a: Audited, options?: { readonly unmanagedUser?: string }): Promise<void>;

  // setup codes (ADR-0017)
  /** Stores a new code (the audit row first) and drops codes that expired more than a day ago. */
  createSetupCode(row: SetupCodeRow, a: Audited): Promise<void>;
  /** The code with this hash if it is neither used nor expired at `now`. */
  findUsableSetupCode(hash: string, now: number): Promise<SetupCodeRow | undefined>;
  /**
   * Uses the code and, in the same batch, creates the first owner (`user`, only while no user exists) or binds the
   * identity to the existing user `userId` (an enabled owner or admin), and writes the audit row. Throws
   * `StorageGuardError` when the code is used, expired or unknown or the target no longer qualifies; nothing is
   * written then. `StorageConflictError` when the identity or email is taken.
   */
  consumeSetupCode(input: ConsumeSetupCodeInput): Promise<void>;

  // sessions (ADR-0017)
  /**
   * Stores the session and the audit row; first revokes the user's oldest live sessions so at most `cap` stay live,
   * the new one included. Returns how many were revoked.
   */
  createSession(row: SessionRow, cap: number, now: number, a: Audited): Promise<number>;
  /**
   * The live (not revoked) session and its user in one query. Expiry is the caller's decision, except for a `token`
   * session: it is live only while its token is neither revoked nor expired at `now` and its user is an owner or admin.
   */
  findSessionByHash(hash: string, now: number): Promise<{ session: SessionRow; user: UserRow } | undefined>;
  getSession(id: string): Promise<SessionRow | undefined>;
  /** Sets last-seen only if it is older than `minIntervalMs` (at most one write a minute per session). */
  touchSession(id: string, now: number, minIntervalMs: number): Promise<void>;
  /** Records a fresh authentication on a live session. */
  setSessionAuthAt(id: string, now: number, a: Audited): Promise<void>;
  revokeSession(id: string, now: number, a: Audited): Promise<void>;
  /** Revokes every live session of the user, except `exceptId`; returns how many. */
  revokeUserSessions(userId: string, now: number, a: Audited, exceptId?: string): Promise<number>;
  /** Live sessions of a user, newest first, one page by keyset. */
  listSessions(userId: string, now: number, page?: SessionPage): Promise<SessionRow[]>;

  // login transactions (ADR-0017)
  /** Stores a transaction and drops those that expired. */
  insertLoginTransaction(row: LoginTransactionRow, now: number): Promise<void>;
  /** Deletes the transaction with this state hash and returns it; exactly one caller gets it. Undefined when unknown, used or expired. */
  consumeLoginTransaction(stateHash: string, now: number): Promise<LoginTransactionRow | undefined>;

  // OAuth (ADR-0019)
  /**
   * A registered (DCR) client and its audit row, only while fewer than `cap` registered clients exist (checked inside
   * the insert, so parallel registrations cannot pass the count together); otherwise `StorageGuardError`.
   */
  registerOAuthClient(
    row: OAuthClientRow,
    cap: number,
    a: Audited,
    options?: {
      /** Registered clients that never led to a connection may number at most this (a reserve for real clients). */
      readonly unconnectedCap?: number;
      /**
       * At most `max` registrations after `since` (epoch ms), counted in the database, so the bound is global on every
       * host and limiter (a Worker's Rate Limiting binding counts per location only).
       */
      readonly recent?: { readonly since: number; readonly max: number };
    },
  ): Promise<void>;
  /** Approves a pending registered (DCR) client (the first approval stays). Audited; not found if missing or CIMD. */
  approveOAuthClient(id: string, now: number, a: Audited): Promise<void>;
  /** Registered (DCR) clients still waiting for an owner's approval. */
  countPendingOAuthClients(): Promise<number>;
  getOAuthClient(id: string): Promise<OAuthClientRow | undefined>;
  /** Registered and cached clients, optionally of one kind. */
  countOAuthClients(kind?: OAuthClientKind): Promise<number>;
  /** A page of clients ordered by id, with their live connections at `now`, optionally of one kind. */
  listOAuthClientsPage(
    filter: { readonly kind?: OAuthClientKind; readonly pending?: boolean },
    now: number,
    page?: KeysetPage,
  ): Promise<PageResult<OAuthClientListRow>>;
  /** Deletes a client; its codes, connections and their tokens go with it (cascade). Audited, not found if missing. */
  deleteOAuthClient(id: string, a: Audited): Promise<void>;
  /**
   * Stores an authorization code (consent given) and drops expired codes. With `client` (a CIMD document just
   * fetched), the client row is upserted in the same batch (name, redirect URIs, `updated_at`; never its kind), so the
   * token endpoint never fetches. With `a`, its audit row goes first.
   */
  insertOAuthCode(
    row: OAuthCodeRow,
    options?: { readonly client?: OAuthClientRow; readonly audit?: Audited },
  ): Promise<void>;
  /** Deletes the unexpired code with this hash and returns it; exactly one caller gets it. */
  consumeOAuthCode(hash: string, now: number): Promise<OAuthCodeRow | undefined>;
  /**
   * The exchange of a consumed code, in ONE batch: the audit row, the revocation (reason `replaced`) of the live
   * connection of the same (user, client, workspace), the new connection and its two tokens, and the client's
   * `last_used_at`. Writes nothing when the user is missing or disabled, or when the user's other live connections
   * already number `cap` or more (the one replaced does not count): both checked inside the statements.
   */
  exchangeOAuthCode(input: OAuthExchangeInput): Promise<OAuthExchangeResult>;
  /**
   * The token with this prefix (either kind), its connection and the connection's user, in one query; undefined if
   * the prefix is unknown. Returned whatever its state: the caller compares the digest in constant time, then checks
   * kind, expiry, revocation, rotation, the connection's state and workspace, and the user.
   */
  findOAuthToken(
    prefix: string,
  ): Promise<
    | { readonly token: OAuthTokenRow; readonly connection: OAuthConnectionRow; readonly user: UserRow }
    | undefined
  >;
  /**
   * Rotates a refresh token in ONE batch: marks it used (only while unused, unrevoked, unexpired at `now`, and its
   * connection live at `now`), and only if that mark landed, inserts the new access and refresh tokens and touches
   * the connection. True when this caller won; of parallel callers exactly one wins.
   */
  rotateOAuthRefresh(input: OAuthRotateInput): Promise<boolean>;
  /**
   * The one replay a just-rotated refresh token is allowed (a client that raced itself, ADR-0019): in ONE batch, marks
   * the token's grace used (only while it was rotated at or after `rotatedSince`, never graced before, unrevoked,
   * unexpired, and its connection live), and only then inserts the new pair. True when this caller got the pair.
   */
  graceOAuthRefresh(input: OAuthRotateInput & { readonly rotatedSince: number }): Promise<boolean>;
  getOAuthConnection(id: string): Promise<OAuthConnectionRow | undefined>;
  /** The live (unrevoked, unexpired at `now`) connection of (user, client, workspace), for the consent page. */
  findLiveOAuthConnection(
    userId: string,
    clientId: string,
    workspaceId: string,
    now: number,
  ): Promise<OAuthConnectionRow | undefined>;
  /** Revokes a connection and its tokens with a reason (the first reason stays). Audited; not found if missing. */
  revokeOAuthConnection(id: string, reason: OAuthRevokedReason, now: number, a: Audited): Promise<void>;
  /** Revokes the live connection issued from this code (a code presented twice); returns how many (0 or 1). */
  revokeOAuthConnectionByCode(codeHash: string, now: number, a: Audited): Promise<number>;
  /** Revokes every live connection of a user and their tokens; returns how many connections. */
  revokeUserOAuthConnections(
    userId: string,
    reason: OAuthRevokedReason,
    now: number,
    a: Audited,
  ): Promise<number>;
  /** Sets last-used only if it is older than `minIntervalMs` (at most one write a minute per connection). */
  touchOAuthConnection(id: string, now: number, minIntervalMs: number): Promise<void>;
  countLiveOAuthConnections(userId: string, now: number): Promise<number>;
  /**
   * A page of connections by (created_at, id) (`userPageKey` makes the key), with user, workspace and client kind.
   * `userId` limits to one user; `memberOrSelf` to members and that user (what an admin may manage); `liveAt` to
   * connections unrevoked and unexpired at that time.
   */
  listOAuthConnectionsPage(
    filter: { readonly userId?: string; readonly memberOrSelf?: string; readonly liveAt?: number },
    page?: KeysetPage,
  ): Promise<PageResult<OAuthConnectionListRow>>;

  // changes (ADR-0021): proposed writes. Terms and rules, never secrets.
  /**
   * Inserts a proposed change unless its requester already has `maxPending` waiting in that workspace (counted in the
   * insert). The same batch drops a few changes past their retention, so a host without scheduled jobs stays small.
   */
  createChange(row: ChangeRecord, maxPending: number): Promise<'ok' | 'too_many'>;
  getChange(id: string): Promise<ChangeRecord | undefined>;
  /** Newest first, of one workspace (null: stdio). */
  listChanges(query: {
    readonly workspaceId: string | null;
    readonly limit: number;
  }): Promise<ChangeRecord[]>;
  /**
   * A page of the changes the caller may see, newest first; the page key is `{createdAt}:{id}`, `after` means older.
   * An empty `visible` is an empty page.
   */
  listChangesPage(visible: readonly ChangeVisibility[], page?: KeysetPage): Promise<PageResult<ChangeRecord>>;
  /**
   * `pending` to `applying` in one batch with `audit`: stale claims are freed as `unknown`, then the change is claimed
   * if it is pending, unexpired, matches the nonce (elicitation), the hourly limit of the whole table is not reached and
   * no other change of the same target is being applied. When the audit write fails, nothing is claimed.
   */
  claimChange(input: ClaimInput, audit: NewAuditRow): Promise<ClaimResult>;
  /** Ends an `applying` change, with its audit row; false when it was not being applied (a freed stale claim). */
  finishChange(
    input: {
      readonly id: string;
      readonly status: 'applied' | 'failed' | 'unknown';
      readonly outcome: string;
      readonly now: number;
    },
    audit: NewAuditRow,
  ): Promise<boolean>;
  /** `pending` to `rejected`, with its audit row; false when it was no longer pending. */
  rejectChange(
    input: { readonly id: string; readonly by: string; readonly now: number },
    audit: NewAuditRow,
  ): Promise<boolean>;
  /**
   * Deletes at most `limit` changes past their retention at `now`: 90 days after they were last touched, 7 days for
   * one nobody ever claimed. Returns how many.
   */
  purgeChanges(now: number, limit?: number): Promise<number>;

  // audit
  appendAudit(row: NewAuditRow): Promise<void>;
  queryAudit(query: AuditQuery): Promise<AuditRow[]>;
  /**
   * Deletes rows older than `before` in chunks (never one long statement); returns how many. With `audit`, its row
   * is written first, in the batch of the first chunk. `options` bounds one call (scheduled jobs): rows per chunk
   * (default 5000) and the most chunks to delete (default: all of them).
   */
  purgeAudit(
    before: number,
    audit?: NewAuditRow,
    options?: { readonly chunk?: number; readonly maxChunks?: number },
  ): Promise<number>;

  // usage (daily quota)
  /** Adds to today's counters and returns the new totals. */
  addUsage(workspaceId: string, day: string, calls: number, upstreamRequests: number): Promise<DailyUsage>;
  getUsage(workspaceId: string, day: string): Promise<DailyUsage>;
  /**
   * One finished tool call: the audit row and the day's counters in ONE batch (one D1 query, atomic: both or neither).
   * Counts `calls` and `upstreamRequests` like `addUsage`; pass 0 upstream requests when the attempts were already
   * counted one by one with `takeUsage` (a workspace with a quota). The same batch adds one call and the row's own
   * `upstreamRequests` to the per-tool counters of `row.name`.
   */
  recordToolCall(row: NewAuditRow, usage: ToolCallUsage): Promise<void>;
  /** Daily totals of a range of days, oldest day first. At most 10 000 rows. */
  listUsage(range: UsageRange): Promise<DailyUsage[]>;
  /** Per-tool totals of a range of days, oldest day first. At most 10 000 rows. The same batch as `recordToolCall` writes them. */
  listToolUsage(range: UsageRange): Promise<ToolUsageRow[]>;
  /**
   * Counts `n` upstream requests in the workspace's and the user's counters of `day` if both stay at or below their
   * quota (null: no limit), and says whether it did. One batch (one D1 query): a refusal by either limit changes
   * neither counter, and concurrent takes never overshoot.
   */
  takeQuotas(
    workspaceId: string,
    userId: string,
    day: string,
    n: number,
    quotas: { readonly workspace: number | null; readonly grant: number | null },
  ): Promise<boolean>;
  /** Upstream requests of the workspace and of this user in it on `day`, in one query. */
  getUsageToday(
    workspaceId: string,
    userId: string,
    day: string,
  ): Promise<{ workspace: number; grant: number }>;
  /** Per-user totals of a range of days, oldest day first. At most 10 000 rows. */
  listGrantUsage(range: UsageRange & { readonly userId?: string }): Promise<GrantUsageRow[]>;
  /** Deletes daily totals (`usage` and per-user) of days before `beforeDay` (`YYYY-MM-DD`), at most `limit` (default 1000); returns how many. */
  purgeUsage(beforeDay: string, limit?: number): Promise<number>;
  /**
   * Deletes sign-in state that can no longer be used: sessions expired or revoked before `now - graceMs`, login
   * transactions expired before `now`, and setup codes used or expired before `now - graceMs`. Also the OAuth state
   * of ADR-0019: codes expired before `now`; tokens expired before `now`, rotated before `now - rotatedKeepMs`, or of a
   * revoked connection; connections revoked or expired before `now - oauthGraceMs` (default 30 days; their tokens go
   * with them); and registered (DCR) clients never used for a connection and created before `now - unusedClientMs`
   * (default 1 hour), or with no live connection and unused since `now - idleClientMs`. At most `limit` rows of each kind
   * (default 1000), in one batch, so a job's query count stays bounded; returns how many of each.
   */
  purgeAuthState(
    now: number,
    options?: {
      readonly graceMs?: number;
      readonly limit?: number;
      readonly oauthGraceMs?: number;
      readonly unusedClientMs?: number;
      /** Registered clients with no live connection and no use for this long are purged (default 30 days). */
      readonly idleClientMs?: number;
      /** Rotated refresh tokens are kept this long for reuse detection (default 7 days). */
      readonly rotatedKeepMs?: number;
    },
  ): Promise<{ sessions: number; loginTransactions: number; setupCodes: number } & OAuthPurgeCounts>;
  /** Deletes per-tool rows of days before `beforeDay` (`YYYY-MM-DD`), at most `limit` (default 1000); returns how many. */
  purgeToolUsage(beforeDay: string, limit?: number): Promise<number>;
  /**
   * Atomically adds `n` upstream requests to the day's counter if the total stays at or below `quota`, and returns the
   * new totals; returns `undefined` (and changes nothing) when it would not fit. Concurrent takes never overshoot.
   */
  takeUsage(workspaceId: string, day: string, n: number, quota: number): Promise<DailyUsage | undefined>;
}

export class StorageConflictError extends Error {
  override readonly name = 'StorageConflictError';
}

/** A guarded change was refused (`KeepOwner`). */
export class StorageGuardError extends Error {
  override readonly name = 'StorageGuardError';
}

export class StorageNotFoundError extends Error {
  override readonly name = 'StorageNotFoundError';
}
