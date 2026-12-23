// SPDX-License-Identifier: Apache-2.0
// The `Storage` implementation over any `SqlDriver` (Node SQLite now, D1 in phase 4). Rules (ADR-0015):
// - every configuration change and its audit row go in ONE batch, the audit insert first; the audit insert of an
//   update or delete is conditional on the target existing, so a missing id writes nothing and reports not-found;
// - reads that must be consistent are one query (`loadAccess`, `findTokenByPrefix`);
// - row columns are snake_case in SQL and camelCase in the row types, mapped only in this file's `*From` functions.

import {
  CHANGE_RETENTION_MS,
  type ChangeRecord,
  type ClaimInput,
  type ClaimResult,
  STALE_CLAIM_MS,
  targetKey,
} from '@livesearch-bridge/core';
import { currentVersion, migrate } from './migrations.ts';
import { createMonitorStore } from './monitor-store.ts';
import { createTaskStorage } from './task-rows.ts';
import type {
  AccessRows,
  AdminGateway,
  Audited,
  AuditQuery,
  AuditRow,
  CredentialRow,
  CredentialStatus,
  DailyUsage,
  DeviceTokenRow,
  GrantListRow,
  GrantRow,
  GrantUsageRow,
  IdentityRow,
  KeysetPage,
  LoginTransactionRow,
  MemberScopeRow,
  NewAuditRow,
  OAuthClientListRow,
  OAuthClientRow,
  OAuthCodeRow,
  OAuthConnectionListRow,
  OAuthConnectionRow,
  OAuthTokenRow,
  PageResult,
  RunResult,
  ScopeImportInput,
  ScopeRow,
  SealedKind,
  SealedRow,
  SessionRow,
  SetupCodeRow,
  SqlDriver,
  SqlStatement,
  SqlValue,
  Storage,
  TokenListRow,
  ToolCallUsage,
  UsageRange,
  UserRow,
  WorkspaceExpectation,
  WorkspaceRow,
  WritesConsent,
} from './types.ts';
import {
  PAGE_DEFAULT,
  PAGE_MAX,
  StorageConflictError,
  StorageGuardError,
  StorageNotFoundError,
} from './types.ts';

type Row = Record<string, SqlValue>;

const USER = ['id', 'email', 'name', 'role', 'disabled_at', 'created_at'] as const;
const CREDENTIAL = [
  'id',
  'name',
  'kind',
  'sealed',
  'hint',
  'status',
  'status_code',
  'checked_at',
  'created_at',
  'updated_at',
  'gateway',
] as const;
const SCOPE = [
  'id',
  'name',
  'config',
  'credential_id',
  'created_at',
  'updated_at',
  'admin_credential_id',
  'admin_writes',
] as const;
const WORKSPACE = [
  'id',
  'name',
  'mode',
  'groups',
  'tools',
  'call_budget',
  'daily_quota',
  'default_scope',
  'member_scopes',
  'disabled_at',
  'created_at',
  'updated_at',
  'write_policy',
] as const;
const MEMBER_SCOPE = [
  'id',
  'user_id',
  'name',
  'config',
  'sealed',
  'hint',
  'status',
  'status_code',
  'checked_at',
  'created_at',
  'updated_at',
] as const;
const GRANT = [
  'id',
  'workspace_id',
  'user_id',
  'scopes',
  'groups',
  'tools',
  'call_budget',
  'created_at',
  'daily_quota',
] as const;
const TOKEN = [
  'id',
  'user_id',
  'name',
  'scope',
  'prefix',
  'hash',
  'created_at',
  'expires_at',
  'last_used_at',
  'revoked_at',
  'issued_by',
] as const;
const AUDIT = [
  'id',
  'at',
  'request_id',
  'user_id',
  'token_id',
  'workspace_id',
  'scopes',
  'action',
  'name',
  'target',
  'arg_names',
  'upstream_requests',
  'duration_ms',
  'outcome',
  'key_fingerprint',
  'session_id',
  'connection_id',
] as const;
const IDENTITY = ['id', 'user_id', 'provider', 'subject', 'created_at'] as const;
const SESSION = [
  'id',
  'user_id',
  'hash',
  'csrf',
  'provider',
  'created_at',
  'last_seen_at',
  'auth_at',
  'expires_at',
  'revoked_at',
  'token_id',
] as const;
const LOGIN_TRANSACTION = [
  'state_hash',
  'provider',
  'sealed',
  'binding_hash',
  'next',
  'setup_hash',
  'reauth_user_id',
  'created_at',
  'expires_at',
] as const;
const SETUP_CODE = ['id', 'hash', 'user_id', 'created_by', 'created_at', 'expires_at', 'used_at'] as const;
/** Dead sessions, expired setup codes: kept this long, then dropped by the next write of their kind. */
const OAUTH_CLIENT = [
  'id',
  'kind',
  'name',
  'redirect_uris',
  'auth_method',
  'secret_hash',
  'created_at',
  'updated_at',
  'last_used_at',
  'grant_types',
  'approved_at',
] as const;
const OAUTH_CODE = [
  'hash',
  'client_id',
  'user_id',
  'workspace_id',
  'redirect_uri',
  'resource',
  'challenge',
  'created_at',
  'expires_at',
  'writes_consent',
  'admin_withheld',
] as const;
const OAUTH_CONNECTION = [
  'id',
  'user_id',
  'client_id',
  'workspace_id',
  'client_name',
  'created_at',
  'last_used_at',
  'expires_at',
  'revoked_at',
  'revoked_reason',
  'code_hash',
  'writes_consent',
  'admin_withheld',
] as const;
const OAUTH_TOKEN = [
  'id',
  'connection_id',
  'kind',
  'prefix',
  'hash',
  'created_at',
  'expires_at',
  'rotated_at',
  'replaced_by',
  'revoked_at',
  'grace_by',
] as const;

const CHANGE = [
  'id',
  'created_at',
  'expires_at',
  'status',
  'requester_id',
  'workspace_id',
  'scope_name',
  'write_key',
  'tool',
  'target',
  'target_key',
  'item_id',
  'before_item',
  'after_item',
  'base_hash',
  'live',
  'warnings',
  'preview',
  'undo_of',
  'nonce_hash',
  'decided_by',
  'decided_at',
  'via',
  'finished_at',
  'outcome',
] as const;
/** Changes dropped by one `createChange`, and by default by one `purgeChanges`. */
const CHANGE_PURGE_ON_CREATE = 50;
const HOUR_MS = 3_600_000;
/** Changes one person may create in an hour, whatever became of them (storage growth). */
export const MAX_CHANGES_PER_HOUR = 60;
/** A change nobody claimed (rejected or expired) can never be undone: it is kept this long only. */
export const UNCLAIMED_RETENTION_MS: number = 7 * 86_400_000;
/** When a change was last touched: what the retention counts from. */
const CHANGE_TOUCHED = 'COALESCE(finished_at, decided_at, expires_at)';

const DEAD_ROW_GRACE_MS = 86_400_000;
/** Revoked or expired OAuth connections are kept this long for the lists, then purged (ADR-0019). */
const OAUTH_DEAD_GRACE_MS = 30 * 86_400_000;
/** A registered client never used for a connection is purged after this long (ADR-0019). */
const OAUTH_UNUSED_CLIENT_MS = 3_600_000;
/** A registered client with no live connection and no use for this long is purged. */
const OAUTH_IDLE_CLIENT_MS = 30 * 86_400_000;
/** Rotated refresh tokens are kept this long for reuse detection. */
const OAUTH_ROTATED_KEEP_MS = 7 * 86_400_000;
const SESSION_PAGE_DEFAULT = 50;
const SESSION_PAGE_MAX = 200;
const AUDIT_INSERT = AUDIT.slice(1);
/** Audit rows deleted per statement, so a purge never holds the database for long. */
const PURGE_CHUNK = 5000;

// ---- SQL fragments -------------------------------------------------------------------------------------------

const list = (cols: readonly string[], alias: string, prefix = ''): string =>
  cols.map((c) => `${alias}.${c} AS ${prefix}${c}`).join(', ');
const jsonObject = (cols: readonly string[], alias: string): string =>
  `json_object(${cols.map((c) => `'${c}', ${alias}.${c}`).join(', ')})`;
const marks = (n: number): string => Array.from({ length: n }, () => '?').join(', ');

// ---- value conversion ----------------------------------------------------------------------------------------

const num = (v: SqlValue | undefined): number => Number(v);
const numOrNull = (v: SqlValue | undefined): number | null =>
  v === null || v === undefined ? null : Number(v);
const str = (v: SqlValue | undefined): string => String(v);
const strOrNull = (v: SqlValue | undefined): string | null =>
  v === null || v === undefined ? null : String(v);
const strList = (v: SqlValue | undefined): string[] => JSON.parse(String(v)) as string[];
const strListOrNull = (v: SqlValue | undefined): string[] | null =>
  v === null || v === undefined ? null : strList(v);
const json = (v: readonly string[]): string => JSON.stringify(v);
const jsonOrNull = (v: readonly string[] | null): string | null => (v === null ? null : JSON.stringify(v));

// ---- row mapping (the one place snake_case meets camelCase) ---------------------------------------------------

const userFrom = (r: Row, p = ''): UserRow => ({
  id: str(r[`${p}id`]),
  email: strOrNull(r[`${p}email`]),
  name: str(r[`${p}name`]),
  role: str(r[`${p}role`]) as UserRow['role'],
  disabledAt: numOrNull(r[`${p}disabled_at`]),
  createdAt: num(r[`${p}created_at`]),
});

const credentialFrom = (r: Row): CredentialRow => ({
  id: str(r['id']),
  name: str(r['name']),
  kind: str(r['kind']) as CredentialRow['kind'],
  gateway: strOrNull(r['gateway']) as AdminGateway | null,
  sealed: str(r['sealed']),
  hint: str(r['hint']),
  status: str(r['status']) as CredentialStatus,
  statusCode: strOrNull(r['status_code']),
  checkedAt: numOrNull(r['checked_at']),
  createdAt: num(r['created_at']),
  updatedAt: num(r['updated_at']),
});

const scopeFrom = (r: Row): ScopeRow => ({
  id: str(r['id']),
  name: str(r['name']),
  config: str(r['config']),
  credentialId: strOrNull(r['credential_id']),
  adminCredentialId: strOrNull(r['admin_credential_id']),
  adminWrites: num(r['admin_writes']) === 1,
  createdAt: num(r['created_at']),
  updatedAt: num(r['updated_at']),
});

const memberScopeFrom = (r: Row): MemberScopeRow => ({
  id: str(r['id']),
  userId: str(r['user_id']),
  name: str(r['name']),
  config: str(r['config']),
  sealed: str(r['sealed']),
  hint: str(r['hint']),
  status: str(r['status']) as CredentialStatus,
  statusCode: strOrNull(r['status_code']),
  checkedAt: numOrNull(r['checked_at']),
  createdAt: num(r['created_at']),
  updatedAt: num(r['updated_at']),
});

const workspaceParams = (w: WorkspaceRow): SqlValue[] => [
  w.id,
  w.name,
  w.mode,
  json(w.groups),
  jsonOrNull(w.tools),
  w.callBudget,
  w.dailyQuota,
  w.defaultScope,
  w.memberScopes ? 1 : 0,
  w.disabledAt,
  w.createdAt,
  w.updatedAt,
  w.writePolicy ?? 'off',
];

const scopeParams = (s: ScopeRow): SqlValue[] => [
  s.id,
  s.name,
  s.config,
  s.credentialId,
  s.createdAt,
  s.updatedAt,
  s.adminCredentialId ?? null,
  s.adminWrites === true ? 1 : 0,
];

const memberScopeParams = (m: MemberScopeRow): SqlValue[] => [
  m.id,
  m.userId,
  m.name,
  m.config,
  m.sealed,
  m.hint,
  m.status,
  m.statusCode,
  m.checkedAt,
  m.createdAt,
  m.updatedAt,
];

const workspaceFrom = (r: Row): WorkspaceRow => ({
  id: str(r['id']),
  name: str(r['name']),
  mode: str(r['mode']) as WorkspaceRow['mode'],
  groups: strList(r['groups']),
  tools: strListOrNull(r['tools']),
  callBudget: num(r['call_budget']),
  dailyQuota: numOrNull(r['daily_quota']),
  defaultScope: strOrNull(r['default_scope']),
  memberScopes: num(r['member_scopes']) === 1,
  writePolicy: str(r['write_policy']) as NonNullable<WorkspaceRow['writePolicy']>,
  disabledAt: numOrNull(r['disabled_at']),
  createdAt: num(r['created_at']),
  updatedAt: num(r['updated_at']),
});

/** The values of `GRANT`, in its order. */
const grantParams = (g: GrantRow): SqlValue[] => [
  g.id,
  g.workspaceId,
  g.userId,
  jsonOrNull(g.scopes),
  jsonOrNull(g.groups),
  jsonOrNull(g.tools),
  g.callBudget,
  g.createdAt,
  g.dailyQuota ?? null,
];

const grantFrom = (r: Row): GrantRow => ({
  // Only when set, so a grant without a quota reads back as it was written.
  ...(numOrNull(r['daily_quota']) === null ? {} : { dailyQuota: num(r['daily_quota']) }),
  id: str(r['id']),
  workspaceId: str(r['workspace_id']),
  userId: str(r['user_id']),
  scopes: strListOrNull(r['scopes']),
  groups: strListOrNull(r['groups']),
  tools: strListOrNull(r['tools']),
  callBudget: numOrNull(r['call_budget']),
  createdAt: num(r['created_at']),
});

const tokenFrom = (r: Row, p = ''): DeviceTokenRow => ({
  id: str(r[`${p}id`]),
  userId: str(r[`${p}user_id`]),
  name: str(r[`${p}name`]),
  scope: str(r[`${p}scope`]) as DeviceTokenRow['scope'],
  prefix: str(r[`${p}prefix`]),
  hash: str(r[`${p}hash`]),
  createdAt: num(r[`${p}created_at`]),
  expiresAt: num(r[`${p}expires_at`]),
  lastUsedAt: numOrNull(r[`${p}last_used_at`]),
  revokedAt: numOrNull(r[`${p}revoked_at`]),
  issuedBy: strOrNull(r[`${p}issued_by`]),
});

const identityFrom = (r: Row, p = ''): IdentityRow => ({
  id: str(r[`${p}id`]),
  userId: str(r[`${p}user_id`]),
  provider: str(r[`${p}provider`]),
  subject: str(r[`${p}subject`]),
  createdAt: num(r[`${p}created_at`]),
});

const sessionFrom = (r: Row, p = ''): SessionRow => ({
  id: str(r[`${p}id`]),
  userId: str(r[`${p}user_id`]),
  hash: str(r[`${p}hash`]),
  csrf: str(r[`${p}csrf`]),
  provider: str(r[`${p}provider`]),
  createdAt: num(r[`${p}created_at`]),
  lastSeenAt: num(r[`${p}last_seen_at`]),
  authAt: num(r[`${p}auth_at`]),
  expiresAt: num(r[`${p}expires_at`]),
  revokedAt: numOrNull(r[`${p}revoked_at`]),
  tokenId: strOrNull(r[`${p}token_id`]),
});

const loginTransactionFrom = (r: Row): LoginTransactionRow => ({
  stateHash: str(r['state_hash']),
  provider: str(r['provider']),
  sealed: str(r['sealed']),
  bindingHash: str(r['binding_hash']),
  next: str(r['next']),
  setupHash: strOrNull(r['setup_hash']),
  reauthUserId: strOrNull(r['reauth_user_id']),
  createdAt: num(r['created_at']),
  expiresAt: num(r['expires_at']),
});

const setupCodeFrom = (r: Row): SetupCodeRow => ({
  id: str(r['id']),
  hash: str(r['hash']),
  userId: strOrNull(r['user_id']),
  createdBy: strOrNull(r['created_by']),
  createdAt: num(r['created_at']),
  expiresAt: num(r['expires_at']),
  usedAt: numOrNull(r['used_at']),
});

const auditFrom = (r: Row): AuditRow => ({
  id: num(r['id']),
  at: num(r['at']),
  requestId: str(r['request_id']),
  userId: strOrNull(r['user_id']),
  tokenId: strOrNull(r['token_id']),
  workspaceId: strOrNull(r['workspace_id']),
  scopes: strList(r['scopes']),
  action: str(r['action']) as AuditRow['action'],
  name: str(r['name']),
  target: strOrNull(r['target']),
  argNames: strList(r['arg_names']),
  upstreamRequests: num(r['upstream_requests']),
  durationMs: num(r['duration_ms']),
  outcome: str(r['outcome']),
  keyFingerprint: strOrNull(r['key_fingerprint']),
  sessionId: strOrNull(r['session_id']),
  connectionId: strOrNull(r['connection_id']),
});

const oauthClientFrom = (r: Row, p = ''): OAuthClientRow => ({
  id: str(r[`${p}id`]),
  kind: str(r[`${p}kind`]) as OAuthClientRow['kind'],
  name: strOrNull(r[`${p}name`]),
  redirectUris: strList(r[`${p}redirect_uris`]),
  authMethod: str(r[`${p}auth_method`]) as OAuthClientRow['authMethod'],
  secretHash: strOrNull(r[`${p}secret_hash`]),
  createdAt: num(r[`${p}created_at`]),
  updatedAt: num(r[`${p}updated_at`]),
  lastUsedAt: numOrNull(r[`${p}last_used_at`]),
  grantTypes: strList(r[`${p}grant_types`]) as OAuthClientRow['grantTypes'],
  approvedAt: numOrNull(r[`${p}approved_at`]),
});
const oauthClientParams = (c: OAuthClientRow): SqlValue[] => [
  c.id,
  c.kind,
  c.name,
  json(c.redirectUris),
  c.authMethod,
  c.secretHash,
  c.createdAt,
  c.updatedAt,
  c.lastUsedAt,
  json(c.grantTypes),
  c.approvedAt,
];

const oauthCodeFrom = (r: Row): OAuthCodeRow => ({
  hash: str(r['hash']),
  clientId: str(r['client_id']),
  userId: str(r['user_id']),
  workspaceId: str(r['workspace_id']),
  redirectUri: str(r['redirect_uri']),
  resource: str(r['resource']),
  challenge: str(r['challenge']),
  createdAt: num(r['created_at']),
  expiresAt: num(r['expires_at']),
  writesConsent: num(r['writes_consent']) as WritesConsent,
  adminWithheld: num(r['admin_withheld']) === 1,
});

const oauthConnectionFrom = (r: Row, p = ''): OAuthConnectionRow => ({
  id: str(r[`${p}id`]),
  userId: str(r[`${p}user_id`]),
  clientId: str(r[`${p}client_id`]),
  workspaceId: str(r[`${p}workspace_id`]),
  clientName: strOrNull(r[`${p}client_name`]),
  createdAt: num(r[`${p}created_at`]),
  lastUsedAt: numOrNull(r[`${p}last_used_at`]),
  expiresAt: num(r[`${p}expires_at`]),
  revokedAt: numOrNull(r[`${p}revoked_at`]),
  revokedReason: strOrNull(r[`${p}revoked_reason`]) as OAuthConnectionRow['revokedReason'],
  codeHash: strOrNull(r[`${p}code_hash`]),
  writesConsent: num(r[`${p}writes_consent`]) as WritesConsent,
  adminWithheld: num(r[`${p}admin_withheld`]) === 1,
});
const oauthConnectionParams = (c: OAuthConnectionRow): SqlValue[] => [
  c.id,
  c.userId,
  c.clientId,
  c.workspaceId,
  c.clientName,
  c.createdAt,
  c.lastUsedAt,
  c.expiresAt,
  c.revokedAt,
  c.revokedReason,
  c.codeHash,
  c.writesConsent ?? 0,
  c.adminWithheld === true ? 1 : 0,
];

const oauthTokenFrom = (r: Row, p = ''): OAuthTokenRow => ({
  id: str(r[`${p}id`]),
  connectionId: str(r[`${p}connection_id`]),
  kind: str(r[`${p}kind`]) as OAuthTokenRow['kind'],
  prefix: str(r[`${p}prefix`]),
  hash: str(r[`${p}hash`]),
  createdAt: num(r[`${p}created_at`]),
  expiresAt: num(r[`${p}expires_at`]),
  rotatedAt: numOrNull(r[`${p}rotated_at`]),
  replacedBy: strOrNull(r[`${p}replaced_by`]),
  revokedAt: numOrNull(r[`${p}revoked_at`]),
  graceBy: strOrNull(r[`${p}grace_by`]),
});
const oauthTokenParams = (t: OAuthTokenRow): SqlValue[] => [
  t.id,
  t.connectionId,
  t.kind,
  t.prefix,
  t.hash,
  t.createdAt,
  t.expiresAt,
  t.rotatedAt,
  t.replacedBy,
  t.revokedAt,
  t.graceBy,
];

const jsonValue = <T>(v: SqlValue | undefined): T | null =>
  v === null || v === undefined ? null : (JSON.parse(String(v)) as T);

const changeFrom = (r: Row): ChangeRecord => ({
  id: str(r['id']),
  createdAt: num(r['created_at']),
  expiresAt: num(r['expires_at']),
  status: str(r['status']) as ChangeRecord['status'],
  requesterId: str(r['requester_id']),
  workspaceId: strOrNull(r['workspace_id']),
  scopeName: str(r['scope_name']),
  writeKey: str(r['write_key']),
  tool: str(r['tool']),
  target: jsonValue(r['target']) as ChangeRecord['target'],
  itemId: str(r['item_id']),
  before: jsonValue(r['before_item']),
  after: jsonValue(r['after_item']),
  baseHash: str(r['base_hash']),
  live: num(r['live']) === 1,
  warnings: strList(r['warnings']),
  preview: jsonValue(r['preview']),
  undoOf: strOrNull(r['undo_of']),
  nonceHash: strOrNull(r['nonce_hash']),
  decidedBy: strOrNull(r['decided_by']),
  decidedAt: numOrNull(r['decided_at']),
  via: strOrNull(r['via']) as ChangeRecord['via'],
  finishedAt: numOrNull(r['finished_at']),
  outcome: strOrNull(r['outcome']),
});
const toJson = (v: unknown): string | null => (v === null ? null : JSON.stringify(v));
const changeParams = (c: ChangeRecord): SqlValue[] => [
  c.id,
  c.createdAt,
  c.expiresAt,
  c.status,
  c.requesterId,
  c.workspaceId,
  c.scopeName,
  c.writeKey,
  c.tool,
  JSON.stringify(c.target),
  targetKey(c.writeKey, c.target),
  c.itemId,
  toJson(c.before),
  toJson(c.after),
  c.baseHash,
  c.live ? 1 : 0,
  json(c.warnings),
  toJson(c.preview),
  c.undoOf,
  c.nonceHash,
  c.decidedBy,
  c.decidedAt,
  c.via,
  c.finishedAt,
  c.outcome,
];
/** Claimed changes go when last touched before `before`, the others already before `unclaimedBefore`. */
const changePurge = (before: number, unclaimedBefore: number, limit: number): SqlStatement => ({
  sql: `DELETE FROM changes WHERE id IN (SELECT id FROM changes
          WHERE created_at < ? AND ${CHANGE_TOUCHED} < CASE WHEN via IS NULL THEN ? ELSE ? END
          ORDER BY created_at LIMIT ?)`,
  params: [Math.max(before, unclaimedBefore), unclaimedBefore, before, limit],
});

const auditParams = (a: NewAuditRow): SqlValue[] => [
  a.at,
  a.requestId,
  a.userId,
  a.tokenId,
  a.workspaceId,
  json(a.scopes),
  a.action,
  a.name,
  a.target,
  json(a.argNames),
  a.upstreamRequests,
  a.durationMs,
  a.outcome,
  a.keyFingerprint,
  a.sessionId ?? null,
  a.connectionId ?? null,
];

// ---- statements ----------------------------------------------------------------------------------------------

/**
 * True when the user `id` is not an enabled owner, or another enabled owner exists: the changes that remove an owner
 * are allowed only then (`KeepOwner`). One condition in SQL, so two concurrent changes cannot both pass it.
 */
const OWNER_KEPT = `((SELECT COUNT(*) FROM users WHERE role = 'owner' AND disabled_at IS NULL AND id <> ?) >= 1
  OR NOT EXISTS (SELECT 1 FROM users WHERE id = ? AND role = 'owner' AND disabled_at IS NULL))`;

/**
 * True when no grant of the user names `writes` or `admin`: whoever has one is managed by owners only (ADR-0021). In SQL,
 * so a grant given while somebody else changes the user cannot slip past.
 */
const UNMANAGED = `NOT EXISTS (SELECT 1 FROM grants g, json_each(g.groups) j
  WHERE g.user_id = ? AND g.groups IS NOT NULL AND j.value IN ('writes', 'admin'))`;

/**
 * What runs before a grant first gives somebody `writes` or `admin`: their sessions, connected apps, unused codes, linked
 * sign-ins and tokens issued by others end, because an administrator may have made one of them while they still managed
 * this person (ADR-0021). They sign in again with the email the owner sees when granting. `user` is an SQL expression for
 * the person. Someone who already holds one of the groups keeps everything; so do an owner's sign-ins, which only owners
 * manage.
 */
function freshStart(user: { sql: string; params: SqlValue[] }, now: number): SqlStatement[] {
  const first = { sql: UNMANAGED.replace('?', user.sql), params: user.params };
  const both = [...user.params, ...first.params];
  return [
    {
      sql: `UPDATE sessions SET revoked_at = ? WHERE revoked_at IS NULL AND user_id = ${user.sql} AND ${first.sql}`,
      params: [now, ...both],
    },
    {
      sql: `UPDATE oauth_tokens SET revoked_at = ? WHERE revoked_at IS NULL AND connection_id IN
              (SELECT id FROM oauth_connections WHERE user_id = ${user.sql} AND revoked_at IS NULL) AND ${first.sql}`,
      params: [now, ...both],
    },
    {
      sql: `UPDATE oauth_connections SET revoked_at = ?, revoked_reason = 'privileged-grant'
              WHERE revoked_at IS NULL AND user_id = ${user.sql} AND ${first.sql}`,
      params: [now, ...both],
    },
    {
      sql: `UPDATE device_tokens SET revoked_at = ? WHERE revoked_at IS NULL
              AND (issued_by IS NULL OR issued_by <> user_id) AND user_id = ${user.sql} AND ${first.sql}`,
      params: [now, ...both],
    },
    {
      sql: `DELETE FROM setup_codes WHERE used_at IS NULL AND user_id = ${user.sql} AND ${first.sql}`,
      params: both,
    },
    { sql: `DELETE FROM oauth_codes WHERE user_id = ${user.sql} AND ${first.sql}`, params: both },
    {
      sql: `DELETE FROM identities WHERE user_id IN (SELECT id FROM users WHERE role <> 'owner')
              AND user_id = ${user.sql} AND ${first.sql}`,
      params: both,
    },
  ];
}
const isPrivileged = (groups: readonly string[] | null | undefined): boolean =>
  groups?.some((g) => g === 'writes' || g === 'admin') ?? false;

/** The guard of a change to a user: keep an owner (`keepOwner`) and/or the role the caller checked (`expectRole`). */
function userGuard(
  id: string,
  options?: { readonly keepOwner?: boolean; readonly expectRole?: string; readonly unmanaged?: boolean },
): { sql: string; params: SqlValue[] } | undefined {
  const parts: string[] = [];
  const params: SqlValue[] = [];
  if (options?.unmanaged) {
    parts.push(UNMANAGED);
    params.push(id);
  }
  if (options?.keepOwner) {
    parts.push(OWNER_KEPT);
    params.push(id, id);
  }
  if (options?.expectRole !== undefined) {
    parts.push('EXISTS (SELECT 1 FROM users WHERE id = ? AND role = ?)');
    params.push(id, options.expectRole);
  }
  return parts.length === 0 ? undefined : { sql: parts.join(' AND '), params };
}

/**
 * The audit insert. With `existsIn`, it only writes when that row exists (updates and deletes of a missing id) and,
 * with `and`, when that extra condition holds.
 */
function auditStatement(
  a: Audited,
  existsIn?: { table: string; id: string },
  and?: { sql: string; params: SqlValue[] },
): SqlStatement {
  const columns = AUDIT_INSERT.join(', ');
  if (!existsIn) {
    return {
      sql: `INSERT INTO audit (${columns}) VALUES (${marks(AUDIT_INSERT.length)})`,
      params: auditParams(a.audit),
    };
  }
  return {
    sql: `INSERT INTO audit (${columns}) SELECT ${marks(AUDIT_INSERT.length)} WHERE EXISTS (SELECT 1 FROM ${existsIn.table} WHERE id = ?)${and ? ` AND ${and.sql}` : ''}`,
    params: [...auditParams(a.audit), existsIn.id, ...(and?.params ?? [])],
  };
}

/** An audit row written only while `cond` holds (the same condition as the change it records). */
function guardedAudit(a: Audited, cond: { sql: string; params: SqlValue[] }): SqlStatement {
  return {
    sql: `INSERT INTO audit (${AUDIT_INSERT.join(', ')}) SELECT ${marks(AUDIT_INSERT.length)} WHERE ${cond.sql}`,
    params: [...auditParams(a.audit), ...cond.params],
  };
}
function conditionalInsert(
  table: string,
  cols: readonly string[],
  params: SqlValue[],
  cond: { sql: string; params: SqlValue[] },
): SqlStatement {
  return {
    sql: `INSERT INTO ${table} (${cols.join(', ')}) SELECT ${marks(cols.length)} WHERE ${cond.sql}`,
    params: [...params, ...cond.params],
  };
}

/** The workspace still has the groups and write policy the caller's checks looked at. */
function workspaceGuard(
  id: string,
  expect: WorkspaceExpectation | undefined,
): { sql: string; params: SqlValue[] } | undefined {
  if (expect === undefined) return undefined;
  return {
    sql: 'EXISTS (SELECT 1 FROM workspaces WHERE id = ? AND groups = ? AND write_policy = ?)',
    params: [id, json(expect.groups), expect.writePolicy],
  };
}

/** Adds to a day's counters, creating the row on first use. */
function usageUpsert(u: ToolCallUsage): SqlStatement {
  return {
    sql: `INSERT INTO usage (workspace_id, day, calls, upstream_requests) VALUES (?, ?, ?, ?)
          ON CONFLICT (workspace_id, day) DO UPDATE SET
            calls = calls + excluded.calls,
            upstream_requests = upstream_requests + excluded.upstream_requests`,
    params: [u.workspaceId, u.day, u.calls, u.upstreamRequests],
  };
}

/** Adds one finished call to the per-tool counters of its workspace and day. */
function toolUsageUpsert(u: ToolCallUsage, tool: string, upstreamRequests: number): SqlStatement {
  return {
    sql: `INSERT INTO tool_usage (workspace_id, day, tool, calls, upstream_requests) VALUES (?, ?, ?, ?, ?)
          ON CONFLICT (workspace_id, day, tool) DO UPDATE SET
            calls = calls + excluded.calls,
            upstream_requests = upstream_requests + excluded.upstream_requests`,
    params: [u.workspaceId, u.day, tool, u.calls, upstreamRequests],
  };
}

/** Adds a finished call to the caller's own counters; nothing when the user was deleted meanwhile. */
function grantUsageUpsert(u: ToolCallUsage, grant: NonNullable<ToolCallUsage['grant']>): SqlStatement {
  return {
    sql: `INSERT INTO grant_usage (workspace_id, user_id, day, calls, upstream_requests)
          SELECT ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM users WHERE id = ?)
          ON CONFLICT (workspace_id, user_id, day) DO UPDATE SET
            calls = calls + excluded.calls,
            upstream_requests = upstream_requests + excluded.upstream_requests`,
    params: [u.workspaceId, grant.userId, u.day, u.calls, grant.upstreamRequests, grant.userId],
  };
}

/**
 * One batch, so one transaction: the user's counter moves only if both limits allow `n` more, and the workspace's only
 * if the user's did (`changes()` is the row count of the statement just before).
 */
function takeQuotaStatements(
  workspaceId: string,
  userId: string,
  day: string,
  n: number,
  quotas: { readonly workspace: number | null; readonly grant: number | null },
): SqlStatement[] {
  return [
    {
      sql: `INSERT INTO grant_usage (workspace_id, user_id, day, calls, upstream_requests)
            SELECT ?, ?, ?, 0, ?
            WHERE (? IS NULL OR COALESCE((SELECT upstream_requests FROM grant_usage
                     WHERE workspace_id = ? AND user_id = ? AND day = ?), 0) + ? <= ?)
              AND (? IS NULL OR COALESCE((SELECT upstream_requests FROM usage
                     WHERE workspace_id = ? AND day = ?), 0) + ? <= ?)
            ON CONFLICT (workspace_id, user_id, day) DO UPDATE SET
              upstream_requests = upstream_requests + excluded.upstream_requests`,
      params: [
        ...[workspaceId, userId, day, n],
        ...[quotas.grant, workspaceId, userId, day, n, quotas.grant],
        ...[quotas.workspace, workspaceId, day, n, quotas.workspace],
      ],
    },
    {
      sql: `INSERT INTO usage (workspace_id, day, calls, upstream_requests)
            SELECT ?, ?, 0, ? WHERE changes() > 0
            ON CONFLICT (workspace_id, day) DO UPDATE SET
              upstream_requests = upstream_requests + excluded.upstream_requests`,
      params: [workspaceId, day, n],
    },
  ];
}

/** The statement behind `queryAudit` (exported so a test can ask the database for its query plan). */
export function auditQuerySql(q: AuditQuery): SqlStatement {
  const where: string[] = [];
  const params: SqlValue[] = [];
  const add = (clause: string, value: SqlValue | undefined): void => {
    if (value === undefined) return;
    where.push(clause);
    params.push(value);
  };
  add('user_id = ?', q.userId);
  add('workspace_id = ?', q.workspaceId);
  add('action = ?', q.action);
  add('name = ?', q.name);
  if (q.namePrefix !== undefined && q.namePrefix !== '') {
    where.push('name >= ? AND name < ?');
    params.push(q.namePrefix, `${q.namePrefix}\x7f`);
  }
  add('outcome = ?', q.outcome);
  if (q.errorsOnly === true) where.push("outcome <> 'ok'");
  add('at >= ?', q.since);
  add('at < ?', q.until);
  add('id < ?', q.beforeId);
  // 1001: the admin API reads one row more than its page (at most 1000) to know whether another page exists.
  const limit = Math.min(1001, Math.max(1, Math.floor(q.limit ?? 100)));
  return {
    sql: `SELECT ${AUDIT.join(', ')} FROM audit${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`,
    params: [...params, limit],
  };
}

const USAGE_RANGE_LIMIT = 10_000;

function usageRangeWhere(r: UsageRange): { where: string; params: SqlValue[] } {
  const params: SqlValue[] = [r.fromDay, r.toDay];
  let where = 'day >= ? AND day <= ?';
  if (r.workspaceId !== undefined) {
    where += ' AND workspace_id = ?';
    params.push(r.workspaceId);
  }
  return { where, params };
}

function updateStatement(
  table: string,
  id: string,
  sets: Array<[string, SqlValue]>,
  where = 'id = ?',
  whereParams: SqlValue[] = [id],
): SqlStatement {
  const assignments = sets.length === 0 ? ['id = id'] : sets.map(([c]) => `${c} = ?`);
  return {
    sql: `UPDATE ${table} SET ${assignments.join(', ')} WHERE ${where}`,
    params: [...sets.map(([, v]) => v), ...whereParams],
  };
}

function convertError(error: unknown): never {
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes('UNIQUE constraint failed')) {
    throw new StorageConflictError(message, { cause: error });
  }
  if (message.includes('credential kind mismatch')) {
    throw new StorageGuardError('a storefront key and an admin key pair cannot stand in for each other', {
      cause: error,
    });
  }
  if (message.includes('FOREIGN KEY constraint failed')) {
    throw new StorageConflictError(`reference constraint failed: ${message}`, { cause: error });
  }
  throw error;
}

export function createSqlStorage(driver: SqlDriver): Storage {
  const tasks = createTaskStorage(driver);
  async function all(statement: SqlStatement): Promise<Row[]> {
    try {
      return await driver.all<Row>(statement);
    } catch (error) {
      return convertError(error);
    }
  }
  /** One keyset page: one bounded query on the unique, indexed `key` column. */
  async function keyset<T>(
    q: {
      readonly select: string;
      readonly from: string;
      readonly key: string;
      /** A composite order: the bound is `{first}:{second}` and the order is these two columns (the key is unused). */
      readonly composite?: { readonly first: string; readonly second: string };
      readonly where?: readonly string[];
      readonly params?: readonly SqlValue[];
      readonly map: (r: Row) => T;
    },
    page: KeysetPage = {},
  ): Promise<PageResult<T>> {
    const limit = Math.min(PAGE_MAX, Math.max(1, Math.floor(page.limit ?? PAGE_DEFAULT)));
    const backwards = page.after === undefined && page.before !== undefined;
    const bound = page.after ?? page.before;
    const where = [...(q.where ?? [])];
    const params: SqlValue[] = [...(q.params ?? [])];
    const op = backwards ? '<' : '>';
    const dir = backwards ? ' DESC' : '';
    let order = `${q.key}${dir}`;
    if (q.composite !== undefined) {
      const { first, second } = q.composite;
      order = `${first}${dir}, ${second}${dir}`;
      if (bound !== undefined) {
        const at = bound.indexOf(':');
        const stamp = Number(bound.slice(0, at));
        if (at < 1 || !Number.isSafeInteger(stamp))
          throw new RangeError('A composite page key is malformed.');
        where.push(`(${first} ${op} ? OR (${first} = ? AND ${second} ${op} ?))`);
        params.push(stamp, stamp, bound.slice(at + 1));
      }
    } else if (bound !== undefined) {
      where.push(`${q.key} ${op} ?`);
      params.push(bound);
    }
    const rows = await all({
      sql: `SELECT ${q.select} FROM ${q.from}${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY ${order} LIMIT ?`,
      params: [...params, limit + 1],
    });
    const more = rows.length > limit;
    const kept = rows.slice(0, limit).map(q.map);
    return { items: backwards ? kept.reverse() : kept, more };
  }

  /**
   * One query: the three rows by join, the scopes and their credentials as JSON arrays (parsed here), for each
   * workspace the user holds a grant on that matches `where`, ordered by workspace name.
   */
  async function accessQuery(where: string, params: SqlValue[], limit: number): Promise<AccessRows[]> {
    const rows = await all({
      sql: `SELECT
            ${jsonObject(USER, 'u')} AS user_json,
            ${jsonObject(WORKSPACE, 'w')} AS workspace_json,
            ${jsonObject(GRANT, 'g')} AS grant_json,
            (SELECT json_group_array(${jsonObject(SCOPE, 's')})
               FROM (SELECT s.* FROM workspace_scopes ws JOIN scopes s ON s.id = ws.scope_id
                      WHERE ws.workspace_id = w.id ORDER BY s.name) s) AS scopes_json,
            (SELECT json_group_array(${jsonObject(CREDENTIAL, 'c')})
               FROM (SELECT DISTINCT c.* FROM workspace_scopes ws
                       JOIN scopes s ON s.id = ws.scope_id
                       JOIN credentials c ON c.id = s.credential_id OR c.id = s.admin_credential_id
                      WHERE ws.workspace_id = w.id ORDER BY c.id) c) AS credentials_json,
            (SELECT json_group_array(${jsonObject(MEMBER_SCOPE, 'm')})
               FROM (SELECT m.* FROM member_scopes m
                      WHERE m.user_id = u.id AND w.member_scopes = 1 AND w.mode = 'stored'
                      ORDER BY m.name) m) AS member_scopes_json
          FROM users u
          JOIN grants g ON g.user_id = u.id
          JOIN workspaces w ON w.id = g.workspace_id
          WHERE ${where}
          ORDER BY w.name
          LIMIT ?`,
      params: [...params, limit],
    });
    return rows.map((r) => {
      const parse = (k: string): Row => JSON.parse(str(r[k])) as Row;
      const parseList = (k: string): Row[] => JSON.parse(str(r[k])) as Row[];
      return {
        user: userFrom(parse('user_json')),
        workspace: workspaceFrom(parse('workspace_json')),
        grant: grantFrom(parse('grant_json')),
        scopes: parseList('scopes_json').map(scopeFrom),
        credentials: parseList('credentials_json').map(credentialFrom),
        memberScopes: parseList('member_scopes_json').map(memberScopeFrom),
      };
    });
  }

  async function run(statement: SqlStatement): Promise<RunResult> {
    try {
      return await driver.run(statement);
    } catch (error) {
      return convertError(error);
    }
  }
  async function batch(statements: readonly SqlStatement[]): Promise<RunResult[]> {
    try {
      return await driver.batch(statements);
    } catch (error) {
      return convertError(error);
    }
  }
  async function one(statement: SqlStatement): Promise<Row | undefined> {
    return (await all(statement))[0];
  }

  /** Audit first (conditional on the target), then the change. Not found when the audit insert wrote nothing. */
  async function changeExisting(
    table: string,
    id: string,
    a: Audited,
    changes: readonly SqlStatement[],
    and?: { sql: string; params: SqlValue[] },
  ): Promise<RunResult[]> {
    const results = await batch([auditStatement(a, { table, id }, and), ...changes]);
    if ((results[0]?.changes ?? 0) === 0) {
      // With a guard, an existing row means the guard refused.
      if (
        and !== undefined &&
        (await one({ sql: `SELECT 1 AS x FROM ${table} WHERE id = ?`, params: [id] }))
      ) {
        throw new StorageGuardError(`${table} ${id}: the change was refused`);
      }
      throw new StorageNotFoundError(`${table} ${id} not found`);
    }
    return results;
  }

  /** Audit first, then the inserts. A unique or reference violation rolls the whole batch back. */
  async function create(a: Audited, inserts: readonly SqlStatement[]): Promise<void> {
    await batch([auditStatement(a), ...inserts]);
  }

  const insert = (table: string, cols: readonly string[], params: SqlValue[]): SqlStatement => ({
    sql: `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${marks(cols.length)})`,
    params,
  });

  const uniqueIds = (ids: readonly string[]): string[] => [...new Set(ids)];

  /** Why a claim wrote nothing, read after the batch: it only chooses the message. */
  async function whyNotClaimed(input: ClaimInput): Promise<ClaimResult> {
    const c = await one({
      sql: 'SELECT status, expires_at, nonce_hash FROM changes WHERE id = ?',
      params: [input.id],
    });
    if (c === undefined || c['status'] !== 'pending') return 'not_pending';
    if (input.via === 'elicitation' && (c['nonce_hash'] === null || c['nonce_hash'] !== input.nonceHash))
      return 'not_pending';
    if (num(c['expires_at']) <= input.now) return 'expired';
    const recent = await one({
      sql: 'SELECT COUNT(*) AS n FROM changes WHERE via IS NOT NULL AND decided_at > ?',
      params: [input.now - HOUR_MS],
    });
    // Anything else is another change of the same target being applied (or one that just was): try again.
    return num(recent?.['n']) >= input.perHour ? 'rate_limited' : 'busy';
  }

  const storage: Storage = {
    tasks,
    monitors: createMonitorStore({
      all,
      run,
      batch,
      auditWhere: (audit, cond) => guardedAudit({ audit }, cond),
    }),

    async migrate() {
      return migrate(driver);
    },
    async schemaVersion() {
      return currentVersion(driver);
    },
    async ping() {
      await all({ sql: 'SELECT 1 AS ok' });
    },
    async close() {
      await driver.close();
    },

    async getSetting(key) {
      const r = await one({ sql: 'SELECT value FROM settings WHERE key = ?', params: [key] });
      return r === undefined ? undefined : str(r['value']);
    },
    async setSetting(key, value, a) {
      const upsert: SqlStatement = {
        sql: 'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value',
        params: [key, value],
      };
      if (a === undefined) await run(upsert);
      else await create(a, [upsert]);
    },

    // ---- users
    async createUser(u, a) {
      await create(a, [insert('users', USER, [u.id, u.email, u.name, u.role, u.disabledAt, u.createdAt])]);
    },
    async updateUser(id, patch, a, options) {
      const sets: Array<[string, SqlValue]> = [];
      if (patch.name !== undefined) sets.push(['name', patch.name]);
      if (patch.email !== undefined) sets.push(['email', patch.email]);
      if (patch.role !== undefined) sets.push(['role', patch.role]);
      if (patch.disabledAt !== undefined) sets.push(['disabled_at', patch.disabledAt]);
      const guard = userGuard(id, options);
      const disables = patch.disabledAt !== undefined && patch.disabledAt !== null;
      const statements: SqlStatement[] = [];
      // Before the change, while the stored role is still the old one: only a role that really changes signs the
      // user out (ADR-0017) and drops their admin tokens (ADR-0014). The guard repeats here, so a refused change
      // (the last owner, a concurrent role change) revokes nothing.
      const changes = (to: string): string =>
        `EXISTS (SELECT 1 FROM users WHERE id = ? AND role <> '${to}')${guard ? ` AND ${guard.sql}` : ''}`;
      const changeParams = (): SqlValue[] => [id, ...(guard?.params ?? [])];
      if (patch.role === 'member' || patch.role === 'admin') {
        statements.push({
          sql: `UPDATE sessions SET revoked_at = COALESCE(revoked_at, ?) WHERE user_id = ? AND revoked_at IS NULL
                  AND ${changes(patch.role)}`,
          params: [a.audit.at, id, ...changeParams()],
        });
      }
      if (patch.role === 'member') {
        statements.push({
          sql: `UPDATE device_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE user_id = ? AND scope = 'admin'
                  AND ${changes('member')}`,
          params: [a.audit.at, id, ...changeParams()],
        });
      }
      statements.push(
        guard === undefined
          ? updateStatement('users', id, sets)
          : updateStatement('users', id, sets, `id = ? AND ${guard.sql}`, [id, ...guard.params]),
      );
      if (disables) {
        // A disabled user holds no admin token and no session; after the change took hold (a refused guard leaves
        // an enabled user, whose sessions stay).
        statements.push(
          {
            sql: `UPDATE device_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE user_id = ? AND scope = 'admin'
                    AND EXISTS (SELECT 1 FROM users WHERE id = ? AND disabled_at IS NOT NULL)`,
            params: [a.audit.at, id, id],
          },
          {
            sql: `UPDATE sessions SET revoked_at = COALESCE(revoked_at, ?) WHERE user_id = ? AND revoked_at IS NULL
                    AND EXISTS (SELECT 1 FROM users WHERE id = ? AND disabled_at IS NOT NULL)`,
            params: [a.audit.at, id, id],
          },
          // And no OAuth connection (ADR-0019): their tokens stop at once.
          {
            sql: `UPDATE oauth_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE revoked_at IS NULL
                    AND connection_id IN (SELECT id FROM oauth_connections WHERE user_id = ? AND revoked_at IS NULL)
                    AND EXISTS (SELECT 1 FROM users WHERE id = ? AND disabled_at IS NOT NULL)`,
            params: [a.audit.at, id, id],
          },
          {
            sql: `UPDATE oauth_connections SET revoked_at = ?, revoked_reason = 'user-disabled'
                    WHERE user_id = ? AND revoked_at IS NULL
                    AND EXISTS (SELECT 1 FROM users WHERE id = ? AND disabled_at IS NOT NULL)`,
            params: [a.audit.at, id, id],
          },
        );
      }
      await changeExisting('users', id, a, statements, guard);
    },
    async deleteUser(id, a, options) {
      const guard = userGuard(id, options);
      await changeExisting(
        'users',
        id,
        a,
        [
          guard === undefined
            ? { sql: 'DELETE FROM users WHERE id = ?', params: [id] }
            : { sql: `DELETE FROM users WHERE id = ? AND ${guard.sql}`, params: [id, ...guard.params] },
        ],
        guard,
      );
    },
    async getUser(id) {
      const r = await one({ sql: `SELECT ${USER.join(', ')} FROM users WHERE id = ?`, params: [id] });
      return r && userFrom(r);
    },
    async listUsers() {
      const rows = await all({ sql: `SELECT ${USER.join(', ')} FROM users ORDER BY created_at, id` });
      return rows.map((r) => userFrom(r));
    },
    async findUserByEmail(email) {
      const r = await one({ sql: `SELECT ${USER.join(', ')} FROM users WHERE email = ?`, params: [email] });
      return r && userFrom(r);
    },
    async listPrivilegedWithoutIdentity(provider) {
      const rows = await all({
        sql: `SELECT ${list(USER, 'u')} FROM users u WHERE u.disabled_at IS NULL AND u.role IN ('owner', 'admin')
                AND NOT EXISTS (SELECT 1 FROM identities i WHERE i.user_id = u.id AND i.provider = ?)
                ORDER BY u.created_at, u.id`,
        params: [provider],
      });
      return rows.map((r) => userFrom(r));
    },
    async countOwners() {
      const r = await one({
        sql: "SELECT COUNT(*) AS n FROM users WHERE role = 'owner' AND disabled_at IS NULL",
      });
      return num(r?.['n']);
    },

    // ---- credentials
    async createCredential(c, a) {
      await create(a, [
        insert('credentials', CREDENTIAL, [
          c.id,
          c.name,
          c.kind,
          c.sealed,
          c.hint,
          c.status,
          c.statusCode,
          c.checkedAt,
          c.createdAt,
          c.updatedAt,
          c.gateway ?? null,
        ]),
      ]);
    },
    async updateCredentialSecret(id, sealed, hint, now, a, gateway) {
      await changeExisting('credentials', id, a, [
        updateStatement('credentials', id, [
          ['sealed', sealed],
          ['hint', hint],
          ...(gateway === undefined ? [] : ([['gateway', gateway]] as Array<[string, SqlValue]>)),
          ['status', 'unknown'],
          ['status_code', null],
          ['checked_at', null],
          ['updated_at', now],
        ]),
      ]);
    },
    async setCredentialStatus(id, status, code, at, a) {
      await changeExisting('credentials', id, a, [
        updateStatement('credentials', id, [
          ['status', status],
          ['status_code', code],
          ['checked_at', at],
        ]),
      ]);
    },
    async deleteCredential(id, a) {
      await changeExisting('credentials', id, a, [
        { sql: 'DELETE FROM credentials WHERE id = ?', params: [id] },
      ]);
    },
    async getCredential(id) {
      const r = await one({
        sql: `SELECT ${CREDENTIAL.join(', ')} FROM credentials WHERE id = ?`,
        params: [id],
      });
      return r && credentialFrom(r);
    },
    async getCredentialByName(name) {
      const r = await one({
        sql: `SELECT ${CREDENTIAL.join(', ')} FROM credentials WHERE name = ?`,
        params: [name],
      });
      return r && credentialFrom(r);
    },
    async listCredentials() {
      const rows = await all({ sql: `SELECT ${CREDENTIAL.join(', ')} FROM credentials ORDER BY name` });
      return rows.map(credentialFrom);
    },
    async listSealedPage(afterId, limit) {
      const rows = await all({
        sql: `SELECT id, sealed, kind FROM (
                SELECT id, sealed, kind FROM credentials
                UNION ALL
                SELECT id, sealed, 'member-scope' AS kind FROM member_scopes
                UNION ALL
                SELECT id, sealed, 'monitor-webhook' AS kind FROM monitors WHERE sealed IS NOT NULL
              ) WHERE (? IS NULL OR id > ?) ORDER BY id LIMIT ?`,
        params: [afterId, afterId, Math.max(1, Math.floor(limit))],
      });
      return rows.map(
        (r): SealedRow => ({
          id: str(r['id']),
          sealed: str(r['sealed']),
          kind: str(r['kind']) as SealedKind,
        }),
      );
    },
    async resealCredentials(rows, audit) {
      if (rows.length === 0) return 0;
      const results = await batch([
        ...(audit === undefined ? [] : [auditStatement({ audit })]),
        // Credentials, personal scopes and monitors share one id space (random ids): the statements of the other tables
        // change nothing.
        ...rows.flatMap((r): SqlStatement[] =>
          ['credentials', 'member_scopes', 'monitors'].map((table) => ({
            sql: `UPDATE ${table} SET sealed = ? WHERE id = ? AND sealed = ?`,
            params: [r.sealed, r.id, r.previous],
          })),
        ),
      ]);
      return results.slice(audit === undefined ? 0 : 1).reduce((n, r) => n + r.changes, 0);
    },

    // ---- scopes
    async createScope(s, a) {
      await create(a, [insert('scopes', SCOPE, scopeParams(s))]);
    },
    async updateScope(id, patch, now, a, options) {
      const sets: Array<[string, SqlValue]> = [];
      if (patch.config !== undefined) sets.push(['config', patch.config]);
      if (patch.credentialId !== undefined) sets.push(['credential_id', patch.credentialId]);
      if (patch.adminCredentialId !== undefined) sets.push(['admin_credential_id', patch.adminCredentialId]);
      // Detaching the admin credential takes "allow writes" with it: a later credential starts read-only.
      const detached = patch.adminCredentialId === null;
      const allow = patch.adminWrites === true && !detached;
      if (detached) sets.push(['admin_writes', 0]);
      else if (patch.adminWrites !== undefined) sets.push(['admin_writes', patch.adminWrites ? 1 : 0]);
      sets.push(['updated_at', now]);
      // Writes are allowed only on a scope that has an admin credential at this moment.
      const has = 'admin_credential_id IS NOT NULL';
      const parts: string[] = [];
      const params: SqlValue[] = [];
      if (allow && patch.adminCredentialId === undefined) parts.push(has);
      // What the caller read when it decided who may make this change.
      const expect = options?.expect;
      if (expect !== undefined) {
        parts.push('credential_id IS ?', 'admin_credential_id IS ?', 'admin_writes = ?');
        params.push(expect.credentialId, expect.adminCredentialId, expect.adminWrites ? 1 : 0);
      }
      if (parts.length === 0) {
        await changeExisting('scopes', id, a, [updateStatement('scopes', id, sets)]);
        return;
      }
      const where = ['id = ?', ...parts].join(' AND ');
      await changeExisting('scopes', id, a, [updateStatement('scopes', id, sets, where, [id, ...params])], {
        sql: `EXISTS (SELECT 1 FROM scopes WHERE ${where})`,
        params: [id, ...params],
      });
    },
    async deleteScope(id, a) {
      await changeExisting('scopes', id, a, [
        {
          sql: 'UPDATE workspaces SET default_scope = NULL, updated_at = ? WHERE default_scope = (SELECT name FROM scopes WHERE id = ?)',
          params: [a.audit.at, id],
        },
        { sql: 'DELETE FROM scopes WHERE id = ?', params: [id] },
      ]);
    },
    async getScope(id) {
      const r = await one({ sql: `SELECT ${SCOPE.join(', ')} FROM scopes WHERE id = ?`, params: [id] });
      return r && scopeFrom(r);
    },
    async getScopeByName(name) {
      const r = await one({ sql: `SELECT ${SCOPE.join(', ')} FROM scopes WHERE name = ?`, params: [name] });
      return r && scopeFrom(r);
    },
    async listScopes() {
      const rows = await all({ sql: `SELECT ${SCOPE.join(', ')} FROM scopes ORDER BY name` });
      return rows.map(scopeFrom);
    },

    // ---- personal scopes (ADR-0018)
    async createMemberScope(m, a, cap) {
      if (cap === undefined) {
        await create(a, [insert('member_scopes', MEMBER_SCOPE, memberScopeParams(m))]);
        return;
      }
      // The cap is part of both statements, so two creates racing past a count made earlier cannot both land.
      const under = {
        sql: '(SELECT COUNT(*) FROM member_scopes WHERE user_id = ?) < ?',
        params: [m.userId, cap] as SqlValue[],
      };
      const results = await batch([
        guardedAudit(a, under),
        conditionalInsert('member_scopes', MEMBER_SCOPE, memberScopeParams(m), under),
      ]);
      if ((results[0]?.changes ?? 0) === 0) throw new StorageGuardError('the personal scope cap is reached');
    },
    async claimCheck(kind, id, now, minIntervalMs) {
      const table = kind === 'member-scope' ? 'member_scopes' : 'credentials';
      const r = await run({
        sql: `UPDATE ${table} SET checked_at = ? WHERE id = ? AND (checked_at IS NULL OR checked_at <= ?)`,
        params: [now, id, now - minIntervalMs],
      });
      return r.changes === 1;
    },
    async updateMemberScopeConfig(id, config, now, a) {
      await changeExisting('member_scopes', id, a, [
        updateStatement('member_scopes', id, [
          ['config', config],
          ['status', 'unknown'],
          ['status_code', null],
          ['updated_at', now],
        ]),
      ]);
    },
    async updateMemberScopeSecret(id, sealed, hint, now, a) {
      await changeExisting('member_scopes', id, a, [
        updateStatement('member_scopes', id, [
          ['sealed', sealed],
          ['hint', hint],
          ['status', 'unknown'],
          ['status_code', null],
          ['updated_at', now],
        ]),
      ]);
    },
    async setMemberScopeStatus(id, status, code, at, a) {
      await changeExisting('member_scopes', id, a, [
        updateStatement('member_scopes', id, [
          ['status', status],
          ['status_code', code],
          ['checked_at', at],
        ]),
      ]);
    },
    async deleteMemberScope(id, a) {
      await changeExisting('member_scopes', id, a, [
        { sql: 'DELETE FROM member_scopes WHERE id = ?', params: [id] },
      ]);
    },
    async getMemberScope(id) {
      const r = await one({
        sql: `SELECT ${MEMBER_SCOPE.join(', ')} FROM member_scopes WHERE id = ?`,
        params: [id],
      });
      return r && memberScopeFrom(r);
    },
    async listMemberScopes(userId) {
      const rows = await all(
        userId === undefined
          ? { sql: `SELECT ${MEMBER_SCOPE.join(', ')} FROM member_scopes ORDER BY user_id, name` }
          : {
              sql: `SELECT ${MEMBER_SCOPE.join(', ')} FROM member_scopes WHERE user_id = ? ORDER BY name`,
              params: [userId],
            },
      );
      return rows.map(memberScopeFrom);
    },

    // ---- workspaces
    async createWorkspace(w, scopeIds, a) {
      await create(a, [
        insert('workspaces', WORKSPACE, [...workspaceParams(w)]),
        ...uniqueIds(scopeIds).map((s) =>
          insert('workspace_scopes', ['workspace_id', 'scope_id'], [w.id, s]),
        ),
      ]);
    },
    async updateWorkspace(id, patch, now, a, options) {
      const sets: Array<[string, SqlValue]> = [];
      if (patch.mode !== undefined) sets.push(['mode', patch.mode]);
      if (patch.groups !== undefined) sets.push(['groups', json(patch.groups)]);
      if (patch.tools !== undefined) sets.push(['tools', jsonOrNull(patch.tools)]);
      if (patch.callBudget !== undefined) sets.push(['call_budget', patch.callBudget]);
      if (patch.dailyQuota !== undefined) sets.push(['daily_quota', patch.dailyQuota]);
      if (patch.defaultScope !== undefined) sets.push(['default_scope', patch.defaultScope]);
      if (patch.memberScopes !== undefined) sets.push(['member_scopes', patch.memberScopes ? 1 : 0]);
      if (patch.writePolicy !== undefined) sets.push(['write_policy', patch.writePolicy]);
      if (patch.disabledAt !== undefined) sets.push(['disabled_at', patch.disabledAt]);
      sets.push(['updated_at', now]);
      const guard = workspaceGuard(id, options?.expect);
      await changeExisting(
        'workspaces',
        id,
        a,
        [
          guard === undefined
            ? updateStatement('workspaces', id, sets)
            : updateStatement('workspaces', id, sets, `id = ? AND ${guard.sql}`, [id, ...guard.params]),
        ],
        guard,
      );
    },
    async setWorkspaceScopes(id, scopeIds, now, a, options) {
      const guard = workspaceGuard(id, options?.expect);
      const also = guard === undefined ? '' : ` AND ${guard.sql}`;
      const alsoParams = guard?.params ?? [];
      const statements: SqlStatement[] = [
        updateStatement('workspaces', id, [['updated_at', now]], `id = ?${also}`, [id, ...alsoParams]),
        { sql: `DELETE FROM workspace_scopes WHERE workspace_id = ?${also}`, params: [id, ...alsoParams] },
        ...uniqueIds(scopeIds).map(
          (s): SqlStatement => ({
            sql: `INSERT INTO workspace_scopes (workspace_id, scope_id) SELECT ?, ? WHERE EXISTS (SELECT 1 FROM workspaces WHERE id = ?)${also}`,
            params: [id, s, id, ...alsoParams],
          }),
        ),
      ];
      await changeExisting('workspaces', id, a, statements, guard);
    },
    async deleteWorkspace(id, a, options) {
      const guard = workspaceGuard(id, options?.expect);
      if (guard === undefined) {
        await changeExisting('workspaces', id, a, [
          { sql: 'DELETE FROM changes WHERE workspace_id = ?', params: [id] },
          { sql: 'DELETE FROM workspaces WHERE id = ?', params: [id] },
        ]);
        return;
      }
      await changeExisting(
        'workspaces',
        id,
        a,
        [
          {
            sql: `DELETE FROM changes WHERE workspace_id = ? AND ${guard.sql}`,
            params: [id, ...guard.params],
          },
          { sql: `DELETE FROM workspaces WHERE id = ? AND ${guard.sql}`, params: [id, ...guard.params] },
        ],
        guard,
      );
    },
    async getWorkspace(id) {
      const r = await one({
        sql: `SELECT ${WORKSPACE.join(', ')} FROM workspaces WHERE id = ?`,
        params: [id],
      });
      return r && workspaceFrom(r);
    },
    async getWorkspaceByName(name) {
      const r = await one({
        sql: `SELECT ${WORKSPACE.join(', ')} FROM workspaces WHERE name = ?`,
        params: [name],
      });
      return r && workspaceFrom(r);
    },
    async listWorkspaces() {
      const rows = await all({ sql: `SELECT ${WORKSPACE.join(', ')} FROM workspaces ORDER BY name` });
      return rows.map(workspaceFrom);
    },
    async workspaceScopeIds(id) {
      const rows = await all({
        sql: 'SELECT ws.scope_id AS scope_id FROM workspace_scopes ws JOIN scopes s ON s.id = ws.scope_id WHERE ws.workspace_id = ? ORDER BY s.name',
        params: [id],
      });
      return rows.map((r) => str(r['scope_id']));
    },

    // ---- grants
    async createGrant(g, a) {
      await create(a, [
        // An owner who gives it to themselves keeps the session they are using.
        ...(isPrivileged(g.groups) && a.audit.userId !== g.userId
          ? freshStart({ sql: '?', params: [g.userId] }, a.audit.at)
          : []),
        insert('grants', GRANT, grantParams(g)),
      ]);
    },
    async updateGrant(id, patch, a, options) {
      const sets: Array<[string, SqlValue]> = [];
      if (patch.scopes !== undefined) sets.push(['scopes', jsonOrNull(patch.scopes)]);
      if (patch.groups !== undefined) sets.push(['groups', jsonOrNull(patch.groups)]);
      if (patch.tools !== undefined) sets.push(['tools', jsonOrNull(patch.tools)]);
      if (patch.callBudget !== undefined) sets.push(['call_budget', patch.callBudget]);
      if (patch.dailyQuota !== undefined) sets.push(['daily_quota', patch.dailyQuota]);
      const self = a.audit.userId;
      const first = isPrivileged(patch.groups)
        ? freshStart(
            { sql: '(SELECT user_id FROM grants WHERE id = ? AND user_id IS NOT ?)', params: [id, self] },
            a.audit.at,
          )
        : [];
      if (options?.expectGroups === undefined) {
        await changeExisting('grants', id, a, [...first, updateStatement('grants', id, sets)]);
        return;
      }
      const groups = jsonOrNull(options.expectGroups);
      const guard = {
        sql: 'EXISTS (SELECT 1 FROM grants WHERE id = ? AND groups IS ?)',
        params: [id, groups],
      };
      await changeExisting(
        'grants',
        id,
        a,
        [
          ...first.map((x) => ({
            sql: `${x.sql} AND ${guard.sql}`,
            params: [...(x.params ?? []), ...guard.params],
          })),
          updateStatement('grants', id, sets, 'id = ? AND groups IS ?', [id, groups]),
        ],
        guard,
      );
    },
    async deleteGrant(id, a) {
      await changeExisting('grants', id, a, [{ sql: 'DELETE FROM grants WHERE id = ?', params: [id] }]);
    },
    async getGrant(id) {
      const r = await one({ sql: `SELECT ${GRANT.join(', ')} FROM grants WHERE id = ?`, params: [id] });
      return r && grantFrom(r);
    },
    async listGrants(filter) {
      const where: string[] = [];
      const params: SqlValue[] = [];
      if (filter?.workspaceId !== undefined) {
        where.push('workspace_id = ?');
        params.push(filter.workspaceId);
      }
      if (filter?.userId !== undefined) {
        where.push('user_id = ?');
        params.push(filter.userId);
      }
      const rows = await all({
        sql: `SELECT ${GRANT.join(', ')} FROM grants${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at, id`,
        params,
      });
      return rows.map(grantFrom);
    },

    async loadAccess(userId, workspaceName): Promise<AccessRows | undefined> {
      const rows = await accessQuery('w.name = ? AND u.id = ?', [workspaceName, userId], 1);
      return rows[0];
    },
    async loadAllAccess(userId, limit) {
      return accessQuery('u.id = ?', [userId], limit);
    },

    async bootstrap(input) {
      const { user: u, workspace: w, grant: g, tokens, audits } = input;
      // The first statement claims the bootstrap only if no user exists; every later statement runs only when the
      // claim (a settings row holding this owner's id) is there, so a lost race writes nothing.
      const claimed = `EXISTS (SELECT 1 FROM settings WHERE key = 'bootstrap' AND value = ?)`;
      const guarded = (sql: string, params: SqlValue[]): SqlStatement => ({
        sql: `${sql} AND ${claimed}`,
        params: [...params, u.id],
      });
      const guardedInsert = (table: string, cols: readonly string[], params: SqlValue[]): SqlStatement =>
        guarded(`INSERT INTO ${table} (${cols.join(', ')}) SELECT ${marks(cols.length)} WHERE 1 = 1`, params);
      const results = await batch([
        {
          sql: `INSERT INTO settings (key, value) SELECT 'bootstrap', ? WHERE NOT EXISTS (SELECT 1 FROM users)
                ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
          params: [u.id],
        },
        ...audits.map((row) => {
          const cols = AUDIT_INSERT;
          return guardedInsert('audit', cols, auditParams(row));
        }),
        guardedInsert('users', USER, [u.id, u.email, u.name, u.role, u.disabledAt, u.createdAt]),
        guardedInsert('workspaces', WORKSPACE, [...workspaceParams(w)]),
        guardedInsert('grants', GRANT, grantParams(g)),
        ...tokens.map((t) =>
          guardedInsert('device_tokens', TOKEN, [
            t.id,
            t.userId,
            t.name,
            t.scope,
            t.prefix,
            t.hash,
            t.createdAt,
            t.expiresAt,
            t.lastUsedAt,
            t.revokedAt,
            t.issuedBy ?? null,
          ]),
        ),
        { sql: `DELETE FROM settings WHERE key = 'bootstrap' AND value = ?`, params: [u.id] },
      ]);
      if ((results[0]?.changes ?? 0) === 0) {
        throw new StorageConflictError('This database already has users.');
      }
    },

    async applyScopeImport(input: ScopeImportInput) {
      await batch([
        ...input.audits.map((row) => auditStatement({ audit: row })),
        ...input.newCredentials.map((c) =>
          insert('credentials', CREDENTIAL, [
            c.id,
            c.name,
            c.kind,
            c.sealed,
            c.hint,
            c.status,
            c.statusCode,
            c.checkedAt,
            c.createdAt,
            c.updatedAt,
            c.gateway ?? null,
          ]),
        ),
        ...input.changedCredentials.map((c) =>
          updateStatement('credentials', c.id, [
            ['sealed', c.sealed],
            ['hint', c.hint],
            ['gateway', c.gateway ?? null],
            ['status', 'unknown'],
            ['status_code', null],
            ['checked_at', null],
            ['updated_at', c.updatedAt],
          ]),
        ),
        ...input.newScopes.map((s) => insert('scopes', SCOPE, scopeParams(s))),
        // A scope that changed since it was read gets NULL in a NOT NULL column, which rolls the whole batch back.
        ...input.changedScopes.map(
          ({ row: s, expect: e }): SqlStatement => ({
            sql: `UPDATE scopes SET config = ?, credential_id = ?, admin_credential_id = ?, updated_at = ?,
                admin_writes = CASE WHEN config = ? AND credential_id IS ? AND admin_credential_id IS ?
                  AND admin_writes = ? THEN ? ELSE NULL END WHERE id = ?`,
            params: [
              s.config,
              s.credentialId,
              s.adminCredentialId ?? null,
              s.updatedAt,
              e.config,
              e.credentialId,
              e.adminCredentialId ?? null,
              e.adminWrites === true ? 1 : 0,
              s.adminWrites === true ? 1 : 0,
              s.id,
            ],
          }),
        ),
      ]).catch((error: unknown) => {
        if (String(error).includes('NOT NULL constraint failed: scopes.admin_writes')) {
          throw new StorageConflictError('A scope changed during the import.', { cause: error });
        }
        throw error;
      });
    },

    async importAll(input) {
      // Same claim as `bootstrap`: the first statement succeeds only on a database without users, and every later
      // statement runs only while that claim row exists, so a lost race writes nothing.
      const claimed = `EXISTS (SELECT 1 FROM settings WHERE key = 'bootstrap' AND value = ?)`;
      const guardedInsert = (table: string, cols: readonly string[], params: SqlValue[]): SqlStatement => ({
        sql: `INSERT INTO ${table} (${cols.join(', ')}) SELECT ${marks(cols.length)} WHERE ${claimed}`,
        params: [...params, input.claim],
      });
      const results = await batch([
        {
          sql: `INSERT INTO settings (key, value) SELECT 'bootstrap', ? WHERE NOT EXISTS (SELECT 1 FROM users)
                ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
          params: [input.claim],
        },
        ...input.audits.map((row) => guardedInsert('audit', AUDIT_INSERT, auditParams(row))),
        ...input.users.map((u) =>
          guardedInsert('users', USER, [u.id, u.email, u.name, u.role, u.disabledAt, u.createdAt]),
        ),
        ...input.credentials.map((c) =>
          guardedInsert('credentials', CREDENTIAL, [
            c.id,
            c.name,
            c.kind,
            c.sealed,
            c.hint,
            c.status,
            c.statusCode,
            c.checkedAt,
            c.createdAt,
            c.updatedAt,
            c.gateway ?? null,
          ]),
        ),
        ...input.memberScopes.map((m) => guardedInsert('member_scopes', MEMBER_SCOPE, memberScopeParams(m))),
        ...input.scopes.map((s) => guardedInsert('scopes', SCOPE, scopeParams(s))),
        ...input.workspaces.flatMap(({ row: w, scopeIds }) => [
          guardedInsert('workspaces', WORKSPACE, [...workspaceParams(w)]),
          ...uniqueIds(scopeIds).map((sid) =>
            guardedInsert('workspace_scopes', ['workspace_id', 'scope_id'], [w.id, sid]),
          ),
        ]),
        ...input.grants.map((g) => guardedInsert('grants', GRANT, grantParams(g))),
        ...input.tokens.map((t) =>
          guardedInsert('device_tokens', TOKEN, [
            t.id,
            t.userId,
            t.name,
            t.scope,
            t.prefix,
            t.hash,
            t.createdAt,
            t.expiresAt,
            t.lastUsedAt,
            t.revokedAt,
            t.issuedBy ?? null,
          ]),
        ),
        ...input.identities.map((i) =>
          guardedInsert('identities', IDENTITY, [i.id, i.userId, i.provider, i.subject, i.createdAt]),
        ),
        { sql: `DELETE FROM settings WHERE key = 'bootstrap' AND value = ?`, params: [input.claim] },
      ]);
      if ((results[0]?.changes ?? 0) === 0) {
        throw new StorageConflictError('This database already has users.');
      }
    },

    // ---- device tokens
    async createToken(t, a, options) {
      const values: SqlValue[] = [
        t.id,
        t.userId,
        t.name,
        t.scope,
        t.prefix,
        t.hash,
        t.createdAt,
        t.expiresAt,
        t.lastUsedAt,
        t.revokedAt,
        t.issuedBy ?? null,
      ];
      const conditions: string[] = [];
      const params: SqlValue[] = [];
      // The caller checked the user's role: write only while the user still has it (no race with a promotion).
      if (options?.userRole !== undefined) {
        conditions.push('EXISTS (SELECT 1 FROM users WHERE id = ? AND role = ?)');
        params.push(t.userId, options.userRole);
      }
      if (options?.unmanaged) {
        conditions.push(UNMANAGED);
        params.push(t.userId);
      }
      // The live-token cap, checked inside the insert so parallel creates cannot pass the count together.
      if (options?.cap !== undefined) {
        conditions.push(
          '(SELECT COUNT(*) FROM device_tokens WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ?) < ?',
        );
        params.push(t.userId, t.createdAt, options.cap);
      }
      if (conditions.length === 0) {
        await create(a, [insert('device_tokens', TOKEN, values)]);
        return;
      }
      const cond = { sql: conditions.join(' AND '), params };
      const results = await batch([
        guardedAudit(a, cond),
        conditionalInsert('device_tokens', TOKEN, values, cond),
      ]);
      if ((results[0]?.changes ?? 0) === 0) {
        throw new StorageGuardError(`user ${t.userId}: the role changed or the live token cap is reached`);
      }
    },
    async getToken(id) {
      const r = await one({
        sql: `SELECT ${TOKEN.join(', ')} FROM device_tokens WHERE id = ?`,
        params: [id],
      });
      return r && tokenFrom(r);
    },
    async findTokenByPrefix(prefix) {
      const r = await one({
        sql: `SELECT ${list(TOKEN, 't', 't_')}, ${list(USER, 'u', 'u_')},
                     CASE WHEN t.issued_by IS NULL OR t.issued_by = t.user_id THEN 1 ELSE 0 END AS issuer_trusted
                FROM device_tokens t JOIN users u ON u.id = t.user_id WHERE t.prefix = ?`,
        params: [prefix],
      });
      return (
        r && {
          token: tokenFrom(r, 't_'),
          user: userFrom(r, 'u_'),
          issuerTrusted: num(r['issuer_trusted']) === 1,
        }
      );
    },
    async touchToken(id, now, minIntervalMs) {
      await run({
        sql: 'UPDATE device_tokens SET last_used_at = ? WHERE id = ? AND (last_used_at IS NULL OR last_used_at <= ?)',
        params: [now, id, now - minIntervalMs],
      });
    },
    async revokeToken(id, now, a) {
      await changeExisting('device_tokens', id, a, [
        {
          sql: 'UPDATE device_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?',
          params: [now, id],
        },
        // A session minted by this token ends with it (ADR-0017).
        {
          sql: 'UPDATE sessions SET revoked_at = COALESCE(revoked_at, ?) WHERE token_id = ?',
          params: [now, id],
        },
      ]);
    },
    async revokeAllTokens(userId, now, a) {
      const results = await batch([
        auditStatement(a),
        {
          sql: 'UPDATE device_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL',
          params: [now, userId],
        },
        {
          sql: `UPDATE sessions SET revoked_at = COALESCE(revoked_at, ?)
                  WHERE token_id IN (SELECT id FROM device_tokens WHERE user_id = ?)`,
          params: [now, userId],
        },
      ]);
      return results[1]?.changes ?? 0;
    },
    async listTokens(userId) {
      const rows = await all({
        sql: `SELECT ${TOKEN.join(', ')} FROM device_tokens${userId === undefined ? '' : ' WHERE user_id = ?'} ORDER BY created_at, id`,
        params: userId === undefined ? [] : [userId],
      });
      return rows.map((r) => tokenFrom(r));
    },
    async countLiveTokens(userId, now) {
      const r = await one({
        sql: 'SELECT COUNT(*) AS n FROM device_tokens WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ?',
        params: [userId, now],
      });
      return num(r?.['n']);
    },

    // ---- identities
    async findIdentity(provider, subject) {
      const r = await one({
        sql: `SELECT ${list(IDENTITY, 'i', 'i_')}, ${list(USER, 'u', 'u_')}
                FROM identities i JOIN users u ON u.id = i.user_id WHERE i.provider = ? AND i.subject = ?`,
        params: [provider, subject],
      });
      return r && { identity: identityFrom(r, 'i_'), user: userFrom(r, 'u_') };
    },
    async getIdentity(id) {
      const r = await one({
        sql: `SELECT ${IDENTITY.join(', ')} FROM identities WHERE id = ?`,
        params: [id],
      });
      return r && identityFrom(r);
    },
    async listIdentities(userId) {
      const rows = await all({
        sql: `SELECT ${IDENTITY.join(', ')} FROM identities WHERE user_id = ? ORDER BY created_at, id`,
        params: [userId],
      });
      return rows.map((r) => identityFrom(r));
    },
    async bindIdentity(row, a) {
      const enabled = `EXISTS (SELECT 1 FROM users WHERE id = ? AND disabled_at IS NULL)`;
      const results = await batch([
        auditStatement(a, { table: 'users', id: row.userId }, { sql: enabled, params: [row.userId] }),
        {
          sql: `INSERT INTO identities (${IDENTITY.join(', ')}) SELECT ${marks(IDENTITY.length)} WHERE ${enabled}`,
          params: [row.id, row.userId, row.provider, row.subject, row.createdAt, row.userId],
        },
      ]);
      if ((results[0]?.changes ?? 0) === 0) throw new StorageGuardError(`user ${row.userId} cannot be bound`);
    },
    async provisionUser(u, row, a) {
      await create(a, [
        insert('users', USER, [u.id, u.email, u.name, u.role, u.disabledAt, u.createdAt]),
        insert('identities', IDENTITY, [row.id, row.userId, row.provider, row.subject, row.createdAt]),
      ]);
    },
    async deleteIdentity(id, a, options) {
      const user = options?.unmanagedUser;
      // The sessions that sign-in opened end with it.
      const endSessions = (and: string, params: SqlValue[]): SqlStatement => ({
        sql: `UPDATE sessions SET revoked_at = ? WHERE revoked_at IS NULL AND EXISTS (SELECT 1 FROM identities i
                WHERE i.id = ? AND i.user_id = sessions.user_id AND i.provider = sessions.provider)${and}`,
        params: [a.audit.at, id, ...params],
      });
      if (user === undefined) {
        await changeExisting('identities', id, a, [
          endSessions('', []),
          { sql: 'DELETE FROM identities WHERE id = ?', params: [id] },
        ]);
        return;
      }
      await changeExisting(
        'identities',
        id,
        a,
        [
          endSessions(` AND ${UNMANAGED}`, [user]),
          { sql: `DELETE FROM identities WHERE id = ? AND ${UNMANAGED}`, params: [id, user] },
        ],
        { sql: UNMANAGED, params: [user] },
      );
    },
    async holdsManagedGrant(userId) {
      const r = await one({ sql: `SELECT ${UNMANAGED} AS free`, params: [userId] });
      return num(r?.['free']) !== 1;
    },
    async getUsers(ids) {
      if (ids.length === 0) return [];
      const rows = await all({
        sql: `SELECT ${USER.join(', ')} FROM users WHERE id IN (SELECT value FROM json_each(?))`,
        params: [JSON.stringify(ids)],
      });
      return rows.map((r) => userFrom(r));
    },
    async loadAccessPairs(pairs) {
      if (pairs.length === 0) return [];
      // One bound parameter however many pairs (D1 binds at most 100).
      return accessQuery(
        `(u.id, w.id) IN (SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?))`,
        [JSON.stringify(pairs.map((p) => [p.userId, p.workspaceId]))],
        pairs.length,
      );
    },

    // ---- setup codes
    async createSetupCode(c, a) {
      await create(a, [
        { sql: 'DELETE FROM setup_codes WHERE expires_at < ?', params: [a.audit.at - DEAD_ROW_GRACE_MS] },
        insert('setup_codes', SETUP_CODE, [
          c.id,
          c.hash,
          c.userId,
          c.createdBy,
          c.createdAt,
          c.expiresAt,
          c.usedAt,
        ]),
      ]);
    },
    async findUsableSetupCode(hash, now) {
      const r = await one({
        sql: `SELECT ${SETUP_CODE.join(', ')} FROM setup_codes WHERE hash = ? AND used_at IS NULL AND expires_at > ?`,
        params: [hash, now],
      });
      return r && setupCodeFrom(r);
    },
    async consumeSetupCode(input) {
      const { identity: ident, newUser: u } = input;
      // The claim (the code marked used by this identity's id) is the first statement and holds only while the
      // code is usable and the target still qualifies; every later statement runs only while the claim is there.
      const target =
        u !== undefined
          ? `user_id IS NULL AND NOT EXISTS (SELECT 1 FROM users)`
          : `(user_id IS NULL OR user_id = ?) AND EXISTS (SELECT 1 FROM users WHERE id = ? AND disabled_at IS NULL AND role IN ('owner', 'admin'))`;
      const targetParams: SqlValue[] = u !== undefined ? [] : [ident.userId, ident.userId];
      const claimed = `EXISTS (SELECT 1 FROM setup_codes WHERE hash = ? AND used_by = ?)`;
      const guarded = (table: string, cols: readonly string[], params: SqlValue[]): SqlStatement => ({
        sql: `INSERT INTO ${table} (${cols.join(', ')}) SELECT ${marks(cols.length)} WHERE ${claimed}`,
        params: [...params, input.hash, ident.id],
      });
      const results = await batch([
        {
          sql: `UPDATE setup_codes SET used_at = ?, used_by = ? WHERE hash = ? AND used_at IS NULL AND expires_at > ? AND ${target}`,
          params: [input.now, ident.id, input.hash, input.now, ...targetParams],
        },
        guarded('audit', AUDIT_INSERT, auditParams(input.audit)),
        ...(u === undefined
          ? []
          : [guarded('users', USER, [u.id, u.email, u.name, u.role, u.disabledAt, u.createdAt])]),
        guarded('identities', IDENTITY, [
          ident.id,
          ident.userId,
          ident.provider,
          ident.subject,
          ident.createdAt,
        ]),
      ]);
      if ((results[0]?.changes ?? 0) === 0) throw new StorageGuardError('the setup code cannot be used');
    },

    // ---- sessions
    async createSession(row, cap, now, a) {
      const results = await batch([
        auditStatement(a),
        {
          sql: `UPDATE sessions SET revoked_at = ? WHERE id IN (
                  SELECT id FROM sessions WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ?
                  ORDER BY created_at DESC, id DESC LIMIT -1 OFFSET ?)`,
          params: [now, row.userId, now, Math.max(0, cap - 1)],
        },
        {
          sql: 'DELETE FROM sessions WHERE user_id = ? AND (expires_at < ? OR revoked_at < ?)',
          params: [row.userId, now - DEAD_ROW_GRACE_MS, now - DEAD_ROW_GRACE_MS],
        },
        insert('sessions', SESSION, [
          row.id,
          row.userId,
          row.hash,
          row.csrf,
          row.provider,
          row.createdAt,
          row.lastSeenAt,
          row.authAt,
          row.expiresAt,
          row.revokedAt,
          row.tokenId,
        ]),
      ]);
      return results[1]?.changes ?? 0;
    },
    async findSessionByHash(hash, now) {
      const r = await one({
        sql: `SELECT ${list(SESSION, 's', 's_')}, ${list(USER, 'u', 'u_')}
                FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.hash = ? AND s.revoked_at IS NULL
                AND (s.token_id IS NULL OR EXISTS (
                  SELECT 1 FROM device_tokens t WHERE t.id = s.token_id AND t.revoked_at IS NULL
                    AND t.expires_at > ? AND u.role IN ('owner', 'admin')))`,
        params: [hash, now],
      });
      return r && { session: sessionFrom(r, 's_'), user: userFrom(r, 'u_') };
    },
    async getSession(id) {
      const r = await one({ sql: `SELECT ${SESSION.join(', ')} FROM sessions WHERE id = ?`, params: [id] });
      return r && sessionFrom(r);
    },
    async touchSession(id, now, minIntervalMs) {
      await run({
        sql: 'UPDATE sessions SET last_seen_at = ? WHERE id = ? AND revoked_at IS NULL AND last_seen_at <= ?',
        params: [now, id, now - minIntervalMs],
      });
    },
    async setSessionAuthAt(id, now, a) {
      await changeExisting('sessions', id, a, [
        { sql: 'UPDATE sessions SET auth_at = ? WHERE id = ? AND revoked_at IS NULL', params: [now, id] },
      ]);
    },
    async revokeSession(id, now, a) {
      await changeExisting('sessions', id, a, [
        {
          sql: 'UPDATE sessions SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?',
          params: [now, id],
        },
      ]);
    },
    async revokeUserSessions(userId, now, a, exceptId) {
      const results = await batch([
        auditStatement(a),
        {
          sql: `UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL${exceptId === undefined ? '' : ' AND id <> ?'}`,
          params: exceptId === undefined ? [now, userId] : [now, userId, exceptId],
        },
      ]);
      return results[1]?.changes ?? 0;
    },
    async listSessions(userId, now, page = {}) {
      const limit = Math.min(SESSION_PAGE_MAX, Math.max(1, Math.floor(page.limit ?? SESSION_PAGE_DEFAULT)));
      const after = page.after;
      const rows = await all({
        sql: `SELECT ${SESSION.join(', ')} FROM sessions WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ?${
          after === undefined ? '' : ' AND (created_at < ? OR (created_at = ? AND id < ?))'
        } ORDER BY created_at DESC, id DESC LIMIT ?`,
        params: [
          userId,
          now,
          ...(after === undefined ? [] : [after.createdAt, after.createdAt, after.id]),
          limit,
        ],
      });
      return rows.map((r) => sessionFrom(r));
    },

    // ---- paged lists (keyset on a unique, indexed key; one bounded query each)
    listUsersPage: (page) =>
      keyset(
        {
          select: USER.join(', '),
          from: 'users',
          key: 'id',
          composite: { first: 'created_at', second: 'id' },
          map: (r) => userFrom(r),
        },
        page,
      ),
    listCredentialsPage: (page) =>
      keyset(
        { select: CREDENTIAL.join(', '), from: 'credentials', key: 'name', map: (r) => credentialFrom(r) },
        page,
      ),
    listScopesPage: (page) =>
      keyset({ select: SCOPE.join(', '), from: 'scopes', key: 'name', map: (r) => scopeFrom(r) }, page),
    listWorkspacesPage: (page) =>
      keyset(
        { select: WORKSPACE.join(', '), from: 'workspaces', key: 'name', map: (r) => workspaceFrom(r) },
        page,
      ),
    async workspaceScopeNamesBetween(from, to) {
      const rows = await all({
        sql: `SELECT w.id AS workspace_id, s.name AS scope_name FROM workspaces w
                JOIN workspace_scopes ws ON ws.workspace_id = w.id JOIN scopes s ON s.id = ws.scope_id
                WHERE w.name >= ? AND w.name <= ? ORDER BY w.name, s.name`,
        params: [from, to],
      });
      const out: Record<string, string[]> = {};
      for (const r of rows) {
        const id = str(r['workspace_id']);
        const names = out[id] ?? [];
        names.push(str(r['scope_name']));
        out[id] = names;
      }
      return out;
    },
    listGrantsPage(filter, page) {
      const where: string[] = [];
      const params: SqlValue[] = [];
      if (filter?.workspaceId !== undefined) {
        where.push('g.workspace_id = ?');
        params.push(filter.workspaceId);
      }
      if (filter?.userId !== undefined) {
        where.push('g.user_id = ?');
        params.push(filter.userId);
      }
      return keyset<GrantListRow>(
        {
          select: `${list(GRANT, 'g')}, u.name AS user_name, w.name AS workspace_name`,
          from: 'grants g JOIN users u ON u.id = g.user_id JOIN workspaces w ON w.id = g.workspace_id',
          key: 'g.id',
          where,
          params,
          map: (r) => ({
            ...grantFrom(r),
            userName: str(r['user_name']),
            workspaceName: str(r['workspace_name']),
          }),
        },
        page,
      );
    },
    listTokensPage(filter, page) {
      const where: string[] = [];
      const params: SqlValue[] = [];
      if (filter?.userId !== undefined) {
        where.push('t.user_id = ?');
        params.push(filter.userId);
      }
      if (filter?.memberOrSelf !== undefined) {
        where.push("(u.role = 'member' OR u.id = ?)");
        params.push(filter.memberOrSelf);
      }
      return keyset<TokenListRow>(
        {
          select: `${list(TOKEN, 't')}, u.name AS user_name, u.role AS user_role`,
          from: 'device_tokens t JOIN users u ON u.id = t.user_id',
          key: 't.id',
          where,
          params,
          map: (r) => ({
            ...tokenFrom(r),
            userName: str(r['user_name']),
            userRole: str(r['user_role']) as TokenListRow['userRole'],
          }),
        },
        page,
      );
    },

    // ---- login transactions
    async insertLoginTransaction(row, now) {
      await batch([
        { sql: 'DELETE FROM login_transactions WHERE expires_at <= ?', params: [now] },
        insert('login_transactions', LOGIN_TRANSACTION, [
          row.stateHash,
          row.provider,
          row.sealed,
          row.bindingHash,
          row.next,
          row.setupHash,
          row.reauthUserId,
          row.createdAt,
          row.expiresAt,
        ]),
      ]);
    },
    async consumeLoginTransaction(stateHash, now) {
      const r = await one({
        sql: `DELETE FROM login_transactions WHERE state_hash = ? AND expires_at > ? RETURNING ${LOGIN_TRANSACTION.join(', ')}`,
        params: [stateHash, now],
      });
      return r && loginTransactionFrom(r);
    },

    // ---- OAuth (ADR-0019)
    async registerOAuthClient(c, cap, a, options = {}) {
      // The caps are part of both statements, so parallel registrations cannot pass a count made earlier. Clients that
      // never connected hold at most `unconnectedCap` slots: the rest is kept for clients people really use.
      const unconnected = options.unconnectedCap ?? cap;
      const recent = options.recent;
      const under = {
        sql: `(SELECT COUNT(*) FROM oauth_clients WHERE kind = 'dcr') < ?
                AND (SELECT COUNT(*) FROM oauth_clients WHERE kind = 'dcr' AND last_used_at IS NULL) < ?${
                  recent === undefined
                    ? ''
                    : `
                AND (SELECT COUNT(*) FROM oauth_clients WHERE kind = 'dcr' AND created_at > ?) < ?`
                }`,
        params: (recent === undefined
          ? [cap, unconnected]
          : [cap, unconnected, recent.since, recent.max]) as SqlValue[],
      };
      const results = await batch([
        guardedAudit(a, under),
        conditionalInsert('oauth_clients', OAUTH_CLIENT, oauthClientParams(c), under),
      ]);
      if ((results[0]?.changes ?? 0) === 0)
        throw new StorageGuardError('the registered client cap is reached');
    },
    async getOAuthClient(id) {
      const r = await one({
        sql: `SELECT ${OAUTH_CLIENT.join(', ')} FROM oauth_clients WHERE id = ?`,
        params: [id],
      });
      return r && oauthClientFrom(r);
    },
    async approveOAuthClient(id, now, a) {
      await changeExisting('oauth_clients', id, a, [
        {
          sql: "UPDATE oauth_clients SET approved_at = COALESCE(approved_at, ?) WHERE id = ? AND kind = 'dcr'",
          params: [now, id],
        },
      ]);
    },
    async countPendingOAuthClients() {
      const r = await one({
        sql: "SELECT COUNT(*) AS n FROM oauth_clients WHERE kind = 'dcr' AND approved_at IS NULL",
        params: [],
      });
      return num(r?.['n']);
    },
    async countOAuthClients(kind) {
      const r = await one({
        sql: `SELECT COUNT(*) AS n FROM oauth_clients${kind === undefined ? '' : ' WHERE kind = ?'}`,
        params: kind === undefined ? [] : [kind],
      });
      return num(r?.['n']);
    },
    listOAuthClientsPage(filter, now, page) {
      const where: string[] = [];
      const params: SqlValue[] = [now];
      if (filter.kind !== undefined) {
        where.push('c.kind = ?');
        params.push(filter.kind);
      }
      if (filter.pending === true) where.push("c.kind = 'dcr' AND c.approved_at IS NULL");
      return keyset<OAuthClientListRow>(
        {
          select: `${list(OAUTH_CLIENT, 'c')}, (SELECT COUNT(*) FROM oauth_connections o
                     WHERE o.client_id = c.id AND o.revoked_at IS NULL AND o.expires_at > ?) AS live_connections`,
          from: 'oauth_clients c',
          key: 'c.id',
          where,
          params,
          map: (r) => ({ ...oauthClientFrom(r), liveConnections: num(r['live_connections']) }),
        },
        page,
      );
    },
    async deleteOAuthClient(id, a) {
      await changeExisting('oauth_clients', id, a, [
        { sql: 'DELETE FROM oauth_clients WHERE id = ?', params: [id] },
      ]);
    },
    async insertOAuthCode(row, options = {}) {
      const statements: SqlStatement[] = [];
      if (options.audit !== undefined) statements.push(auditStatement(options.audit));
      statements.push({ sql: 'DELETE FROM oauth_codes WHERE expires_at <= ?', params: [row.createdAt] });
      const c = options.client;
      if (c !== undefined) {
        statements.push({
          sql: `INSERT INTO oauth_clients (${OAUTH_CLIENT.join(', ')}) VALUES (${marks(OAUTH_CLIENT.length)})
                ON CONFLICT (id) DO UPDATE SET name = excluded.name, redirect_uris = excluded.redirect_uris,
                  auth_method = excluded.auth_method, grant_types = excluded.grant_types,
                  updated_at = excluded.updated_at
                WHERE oauth_clients.kind = excluded.kind`,
          params: oauthClientParams(c),
        });
      }
      statements.push(
        insert('oauth_codes', OAUTH_CODE, [
          row.hash,
          row.clientId,
          row.userId,
          row.workspaceId,
          row.redirectUri,
          row.resource,
          row.challenge,
          row.createdAt,
          row.expiresAt,
          row.writesConsent ?? 0,
          row.adminWithheld === true ? 1 : 0,
        ]),
      );
      await batch(statements);
    },
    async consumeOAuthCode(hash, now) {
      const r = await one({
        sql: `DELETE FROM oauth_codes WHERE hash = ? AND expires_at > ? RETURNING ${OAUTH_CODE.join(', ')}`,
        params: [hash, now],
      });
      return r && oauthCodeFrom(r);
    },
    async exchangeOAuthCode(input) {
      const { connection: c, access, refresh, cap, now } = input;
      // The same condition guards every statement. It does not count the (user, client, workspace) being replaced,
      // so its value is the same before and after the replacement and the insert of this batch.
      const cond = {
        sql: `EXISTS (SELECT 1 FROM users WHERE id = ? AND disabled_at IS NULL)
                AND (SELECT COUNT(*) FROM oauth_connections WHERE user_id = ? AND revoked_at IS NULL
                       AND expires_at > ? AND NOT (client_id = ? AND workspace_id = ?)) < ?`,
        params: [c.userId, c.userId, now, c.clientId, c.workspaceId, cap] as SqlValue[],
      };
      const created = {
        sql: 'EXISTS (SELECT 1 FROM oauth_connections WHERE id = ?)',
        params: [c.id] as SqlValue[],
      };
      const results = await batch([
        guardedAudit({ audit: input.audit }, cond),
        {
          sql: `UPDATE oauth_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE connection_id IN (
                  SELECT id FROM oauth_connections WHERE user_id = ? AND client_id = ? AND workspace_id = ?
                    AND revoked_at IS NULL) AND ${cond.sql}`,
          params: [now, c.userId, c.clientId, c.workspaceId, ...cond.params],
        },
        {
          sql: `UPDATE oauth_connections SET revoked_at = ?, revoked_reason = 'replaced'
                  WHERE user_id = ? AND client_id = ? AND workspace_id = ? AND revoked_at IS NULL AND ${cond.sql}`,
          params: [now, c.userId, c.clientId, c.workspaceId, ...cond.params],
        },
        conditionalInsert('oauth_connections', OAUTH_CONNECTION, oauthConnectionParams(c), cond),
        conditionalInsert('oauth_tokens', OAUTH_TOKEN, oauthTokenParams(access), created),
        ...(refresh === undefined
          ? []
          : [conditionalInsert('oauth_tokens', OAUTH_TOKEN, oauthTokenParams(refresh), created)]),
        {
          sql: `UPDATE oauth_clients SET last_used_at = ? WHERE id = ? AND ${created.sql}`,
          params: [now, c.clientId, ...created.params],
        },
      ]);
      if ((results[0]?.changes ?? 0) === 1) return { ok: true };
      const u = await one({
        sql: 'SELECT 1 AS x FROM users WHERE id = ? AND disabled_at IS NULL',
        params: [c.userId],
      });
      return { ok: false, reason: u === undefined ? 'user' : 'cap' };
    },
    async findOAuthToken(prefix) {
      const r = await one({
        sql: `SELECT ${list(OAUTH_TOKEN, 't', 't_')}, ${list(OAUTH_CONNECTION, 'c', 'c_')}, ${list(USER, 'u', 'u_')}
                FROM oauth_tokens t JOIN oauth_connections c ON c.id = t.connection_id
                JOIN users u ON u.id = c.user_id WHERE t.prefix = ?`,
        params: [prefix],
      });
      return (
        r && {
          token: oauthTokenFrom(r, 't_'),
          connection: oauthConnectionFrom(r, 'c_'),
          user: userFrom(r, 'u_'),
        }
      );
    },
    async rotateOAuthRefresh(input) {
      const { refreshId, access, refresh, now } = input;
      // The claim names the new refresh token, so only the batch whose claim landed inserts (as setup codes do).
      const claimed = {
        sql: 'EXISTS (SELECT 1 FROM oauth_tokens WHERE id = ? AND replaced_by = ?)',
        params: [refreshId, refresh.id] as SqlValue[],
      };
      const results = await batch([
        {
          sql: `UPDATE oauth_tokens SET rotated_at = ?, replaced_by = ?
                  WHERE id = ? AND kind = 'refresh' AND rotated_at IS NULL AND revoked_at IS NULL AND expires_at > ?
                    AND EXISTS (SELECT 1 FROM oauth_connections c WHERE c.id = oauth_tokens.connection_id
                      AND c.revoked_at IS NULL AND c.expires_at > ?)`,
          params: [now, refresh.id, refreshId, now, now],
        },
        conditionalInsert('oauth_tokens', OAUTH_TOKEN, oauthTokenParams(access), claimed),
        conditionalInsert('oauth_tokens', OAUTH_TOKEN, oauthTokenParams(refresh), claimed),
        {
          sql: `UPDATE oauth_connections SET last_used_at = ? WHERE id = ? AND ${claimed.sql}`,
          params: [now, refresh.connectionId, ...claimed.params],
        },
      ]);
      return (results[0]?.changes ?? 0) === 1;
    },
    async graceOAuthRefresh(input) {
      const { refreshId, access, refresh, now, rotatedSince } = input;
      const claimed = {
        sql: 'EXISTS (SELECT 1 FROM oauth_tokens WHERE id = ? AND grace_by = ?)',
        params: [refreshId, refresh.id] as SqlValue[],
      };
      const results = await batch([
        {
          sql: `UPDATE oauth_tokens SET grace_by = ?
                  WHERE id = ? AND kind = 'refresh' AND rotated_at IS NOT NULL AND rotated_at >= ? AND grace_by IS NULL
                    AND revoked_at IS NULL AND expires_at > ?
                    AND EXISTS (SELECT 1 FROM oauth_connections c WHERE c.id = oauth_tokens.connection_id
                      AND c.revoked_at IS NULL AND c.expires_at > ?)`,
          params: [refresh.id, refreshId, rotatedSince, now, now],
        },
        conditionalInsert('oauth_tokens', OAUTH_TOKEN, oauthTokenParams(access), claimed),
        conditionalInsert('oauth_tokens', OAUTH_TOKEN, oauthTokenParams(refresh), claimed),
      ]);
      return (results[0]?.changes ?? 0) === 1;
    },
    async getOAuthConnection(id) {
      const r = await one({
        sql: `SELECT ${OAUTH_CONNECTION.join(', ')} FROM oauth_connections WHERE id = ?`,
        params: [id],
      });
      return r && oauthConnectionFrom(r);
    },
    async findLiveOAuthConnection(userId, clientId, workspaceId, now) {
      const r = await one({
        sql: `SELECT ${OAUTH_CONNECTION.join(', ')} FROM oauth_connections
                WHERE user_id = ? AND client_id = ? AND workspace_id = ? AND revoked_at IS NULL AND expires_at > ?`,
        params: [userId, clientId, workspaceId, now],
      });
      return r && oauthConnectionFrom(r);
    },
    async revokeOAuthConnection(id, reason, now, a) {
      await changeExisting('oauth_connections', id, a, [
        {
          sql: 'UPDATE oauth_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE connection_id = ?',
          params: [now, id],
        },
        {
          sql: `UPDATE oauth_connections SET revoked_reason = CASE WHEN revoked_at IS NULL THEN ? ELSE revoked_reason END,
                  revoked_at = COALESCE(revoked_at, ?) WHERE id = ?`,
          params: [reason, now, id],
        },
      ]);
    },
    async revokeOAuthConnectionByCode(codeHash, now, a) {
      const live = {
        sql: 'EXISTS (SELECT 1 FROM oauth_connections WHERE code_hash = ? AND revoked_at IS NULL)',
        params: [codeHash] as SqlValue[],
      };
      const results = await batch([
        guardedAudit(a, live),
        {
          sql: `UPDATE oauth_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE connection_id IN (
                  SELECT id FROM oauth_connections WHERE code_hash = ? AND revoked_at IS NULL)`,
          params: [now, codeHash],
        },
        {
          sql: `UPDATE oauth_connections SET revoked_at = ?, revoked_reason = 'code-reuse'
                  WHERE code_hash = ? AND revoked_at IS NULL`,
          params: [now, codeHash],
        },
      ]);
      return results[2]?.changes ?? 0;
    },
    async revokeUserOAuthConnections(userId, reason, now, a) {
      const results = await batch([
        auditStatement(a),
        {
          sql: `UPDATE oauth_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE connection_id IN (
                  SELECT id FROM oauth_connections WHERE user_id = ? AND revoked_at IS NULL)`,
          params: [now, userId],
        },
        {
          sql: 'UPDATE oauth_connections SET revoked_at = ?, revoked_reason = ? WHERE user_id = ? AND revoked_at IS NULL',
          params: [now, reason, userId],
        },
      ]);
      return results[2]?.changes ?? 0;
    },
    async touchOAuthConnection(id, now, minIntervalMs) {
      await run({
        sql: `UPDATE oauth_connections SET last_used_at = ?
                WHERE id = ? AND revoked_at IS NULL AND (last_used_at IS NULL OR last_used_at <= ?)`,
        params: [now, id, now - minIntervalMs],
      });
    },
    async countLiveOAuthConnections(userId, now) {
      const r = await one({
        sql: 'SELECT COUNT(*) AS n FROM oauth_connections WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ?',
        params: [userId, now],
      });
      return num(r?.['n']);
    },
    listOAuthConnectionsPage(filter, page) {
      const where: string[] = [];
      const params: SqlValue[] = [];
      if (filter.userId !== undefined) {
        where.push('o.user_id = ?');
        params.push(filter.userId);
      }
      if (filter.memberOrSelf !== undefined) {
        where.push("(u.role = 'member' OR u.id = ?)");
        params.push(filter.memberOrSelf);
      }
      if (filter.liveAt !== undefined) {
        where.push('o.revoked_at IS NULL AND o.expires_at > ?');
        params.push(filter.liveAt);
      }
      return keyset<OAuthConnectionListRow>(
        {
          select: `${list(OAUTH_CONNECTION, 'o')}, u.name AS user_name, u.email AS user_email, u.role AS user_role,
                   w.name AS workspace_name, c.kind AS client_kind`,
          from: `oauth_connections o JOIN users u ON u.id = o.user_id JOIN workspaces w ON w.id = o.workspace_id
                 JOIN oauth_clients c ON c.id = o.client_id`,
          key: 'o.id',
          composite: { first: 'o.created_at', second: 'o.id' },
          where,
          params,
          map: (r) => ({
            ...oauthConnectionFrom(r),
            userName: str(r['user_name']),
            userEmail: strOrNull(r['user_email']),
            userRole: str(r['user_role']) as OAuthConnectionListRow['userRole'],
            workspaceName: str(r['workspace_name']),
            clientKind: str(r['client_kind']) as OAuthConnectionListRow['clientKind'],
          }),
        },
        page,
      );
    },

    // ---- audit
    // ---- changes (ADR-0021)
    async createChange(c, maxPending) {
      const under = {
        sql: `(SELECT COUNT(*) FROM changes WHERE requester_id = ? AND workspace_id IS ? AND status = 'pending'
                 AND expires_at > ?) < ?
              AND (SELECT COUNT(*) FROM changes WHERE requester_id = ? AND created_at > ?) < ?`,
        params: [
          c.requesterId,
          c.workspaceId,
          c.createdAt,
          maxPending,
          c.requesterId,
          c.createdAt - HOUR_MS,
          MAX_CHANGES_PER_HOUR,
        ] as SqlValue[],
      };
      const results = await batch([
        changePurge(
          c.createdAt - CHANGE_RETENTION_MS,
          c.createdAt - UNCLAIMED_RETENTION_MS,
          CHANGE_PURGE_ON_CREATE,
        ),
        conditionalInsert('changes', CHANGE, changeParams(c), under),
      ]);
      return (results[1]?.changes ?? 0) > 0 ? 'ok' : 'too_many';
    },
    async getChange(id) {
      const r = await one({ sql: `SELECT ${CHANGE.join(', ')} FROM changes WHERE id = ?`, params: [id] });
      return r && changeFrom(r);
    },
    async listChanges(query) {
      const rows = await all({
        sql: `SELECT ${CHANGE.join(', ')} FROM changes WHERE workspace_id IS ? ORDER BY created_at DESC, id DESC LIMIT ?`,
        params: [query.workspaceId, Math.min(PAGE_MAX, Math.max(1, Math.floor(query.limit)))],
      });
      return rows.map(changeFrom);
    },
    async listChangesPage(visible, page = {}) {
      if (visible.length === 0) return { items: [], more: false };
      const limit = Math.min(PAGE_MAX, Math.max(1, Math.floor(page.limit ?? PAGE_DEFAULT)));
      const backwards = page.after === undefined && page.before !== undefined;
      const bound = page.after ?? page.before;
      // One bound parameter however many workspaces and scopes (D1 binds at most 100).
      const where = [
        `(workspace_id, scope_name) IN (SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?))`,
      ];
      const params: SqlValue[] = [JSON.stringify(visible.map((v) => [v.workspaceId, v.scopeName]))];
      // Newest first: the page after a key holds older changes, the page before it newer ones.
      const op = backwards ? '>' : '<';
      const dir = backwards ? 'ASC' : 'DESC';
      if (bound !== undefined) {
        const at = bound.indexOf(':');
        const stamp = Number(bound.slice(0, at));
        if (at < 1 || !Number.isSafeInteger(stamp))
          throw new RangeError('A composite page key is malformed.');
        where.push(`(created_at ${op} ? OR (created_at = ? AND id ${op} ?))`);
        params.push(stamp, stamp, bound.slice(at + 1));
      }
      const rows = await all({
        sql: `SELECT ${CHANGE.join(', ')} FROM changes WHERE ${where.join(' AND ')} ORDER BY created_at ${dir}, id ${dir} LIMIT ?`,
        params: [...params, limit + 1],
      });
      const items = rows.slice(0, limit).map(changeFrom);
      return { items: backwards ? items.reverse() : items, more: rows.length > limit };
    },
    async claimChange(input, audit) {
      const nonce = input.via === 'elicitation' ? (input.nonceHash ?? null) : null;
      // The same condition guards the audit row and the claim; a batch is one transaction, so both see one state.
      const claimable = `EXISTS (SELECT 1 FROM changes c WHERE c.id = ? AND c.status = 'pending' AND c.expires_at > ?
            ${input.via === 'elicitation' ? 'AND c.nonce_hash = ?' : ''}
            AND NOT EXISTS (SELECT 1 FROM changes a WHERE a.status = 'applying' AND a.target_key = c.target_key))
          AND (SELECT COUNT(*) FROM changes WHERE via IS NOT NULL AND decided_at > ?) < ?`;
      const claimParams: SqlValue[] = [
        input.id,
        input.now,
        ...(input.via === 'elicitation' ? [nonce] : []),
        input.now - HOUR_MS,
        input.perHour,
      ];
      const results = await batch([
        {
          sql: `UPDATE changes SET status = 'unknown', finished_at = ?, outcome = 'LB_INTERNAL'
                  WHERE status = 'applying' AND decided_at <= ?`,
          params: [input.now, input.now - STALE_CLAIM_MS],
        },
        guardedAudit({ audit }, { sql: claimable, params: claimParams }),
        {
          sql: `UPDATE changes SET status = 'applying', decided_by = ?, decided_at = ?, via = ?
                  WHERE id = ? AND ${claimable}`,
          params: [input.by, input.now, input.via, input.id, ...claimParams],
        },
      ]);
      if ((results[2]?.changes ?? 0) > 0) return 'ok';
      return whyNotClaimed(input);
    },
    async finishChange(input, audit) {
      const applying = {
        sql: `EXISTS (SELECT 1 FROM changes WHERE id = ? AND status = 'applying')`,
        params: [input.id] as SqlValue[],
      };
      const results = await batch([
        guardedAudit({ audit }, applying),
        {
          sql: `UPDATE changes SET status = ?, outcome = ?, finished_at = ? WHERE id = ? AND status = 'applying'`,
          params: [input.status, input.outcome, input.now, input.id],
        },
      ]);
      return (results[1]?.changes ?? 0) > 0;
    },
    async rejectChange(input, audit) {
      const pending = {
        sql: `EXISTS (SELECT 1 FROM changes WHERE id = ? AND status = 'pending')`,
        params: [input.id] as SqlValue[],
      };
      const results = await batch([
        guardedAudit({ audit }, pending),
        {
          sql: `UPDATE changes SET status = 'rejected', decided_by = ?, decided_at = ? WHERE id = ? AND status = 'pending'`,
          params: [input.by, input.now, input.id],
        },
      ]);
      return (results[1]?.changes ?? 0) > 0;
    },
    async purgeChanges(now, limit = PURGE_CHUNK) {
      const statement = changePurge(
        now - CHANGE_RETENTION_MS,
        now - UNCLAIMED_RETENTION_MS,
        Math.max(1, Math.floor(limit)),
      );
      return (await run(statement)).changes;
    },

    async appendAudit(row) {
      await run(auditStatement({ audit: row }));
    },
    async queryAudit(q: AuditQuery) {
      return (await all(auditQuerySql(q))).map(auditFrom);
    },
    async purgeAudit(before, audit, options = {}) {
      const size = Math.max(1, Math.floor(options.chunk ?? PURGE_CHUNK));
      const maxChunks = options.maxChunks === undefined ? Number.POSITIVE_INFINITY : options.maxChunks;
      const chunk: SqlStatement = {
        sql: 'DELETE FROM audit WHERE id IN (SELECT id FROM audit WHERE at < ? ORDER BY id LIMIT ?)',
        params: [before, size],
      };
      let total = 0;
      let first = true;
      // A bound of zero (or less) deletes nothing, not one chunk.
      for (let done = 0; done < maxChunks; done++) {
        const results =
          first && audit !== undefined ? await batch([auditStatement({ audit }), chunk]) : [await run(chunk)];
        first = false;
        const n = (results[results.length - 1] as RunResult).changes;
        total += n;
        if (n < size) return total;
      }
      return total;
    },

    // ---- usage
    async addUsage(workspaceId, day, calls, upstreamRequests): Promise<DailyUsage> {
      const r = await one({
        sql: `INSERT INTO usage (workspace_id, day, calls, upstream_requests) VALUES (?, ?, ?, ?)
              ON CONFLICT (workspace_id, day) DO UPDATE SET
                calls = calls + excluded.calls,
                upstream_requests = upstream_requests + excluded.upstream_requests
              RETURNING calls, upstream_requests`,
        params: [workspaceId, day, calls, upstreamRequests],
      });
      return { workspaceId, day, calls: num(r?.['calls']), upstreamRequests: num(r?.['upstream_requests']) };
    },
    async recordToolCall(row, usage) {
      await batch([
        auditStatement({ audit: row }),
        usageUpsert(usage),
        toolUsageUpsert(usage, row.name, row.upstreamRequests),
        ...(usage.grant === undefined ? [] : [grantUsageUpsert(usage, usage.grant)]),
      ]);
    },
    async listUsage(range) {
      const { where, params } = usageRangeWhere(range);
      const rows = await all({
        sql: `SELECT workspace_id, day, calls, upstream_requests FROM usage WHERE ${where} ORDER BY day, workspace_id LIMIT ?`,
        params: [...params, USAGE_RANGE_LIMIT],
      });
      return rows.map((r) => ({
        workspaceId: str(r['workspace_id']),
        day: str(r['day']),
        calls: num(r['calls']),
        upstreamRequests: num(r['upstream_requests']),
      }));
    },
    async listToolUsage(range) {
      const { where, params } = usageRangeWhere(range);
      const rows = await all({
        sql: `SELECT workspace_id, day, tool, calls, upstream_requests FROM tool_usage WHERE ${where} ORDER BY day, workspace_id, tool LIMIT ?`,
        params: [...params, USAGE_RANGE_LIMIT],
      });
      return rows.map((r) => ({
        workspaceId: str(r['workspace_id']),
        day: str(r['day']),
        tool: str(r['tool']),
        calls: num(r['calls']),
        upstreamRequests: num(r['upstream_requests']),
      }));
    },
    async purgeUsage(beforeDay, limit = PURGE_CHUNK) {
      const params = [beforeDay, Math.max(1, Math.floor(limit))];
      const results = await batch(
        ['usage', 'grant_usage'].map((table) => ({
          sql: `DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} WHERE day < ? LIMIT ?)`,
          params,
        })),
      );
      return results.reduce((n, r) => n + r.changes, 0);
    },
    async takeQuotas(workspaceId, userId, day, n, quotas): Promise<boolean> {
      const results = await batch(takeQuotaStatements(workspaceId, userId, day, n, quotas));
      return (results[0]?.changes ?? 0) > 0;
    },
    async getUsageToday(workspaceId, userId, day) {
      const r = await one({
        sql: `SELECT
                (SELECT upstream_requests FROM usage WHERE workspace_id = ? AND day = ?) AS w,
                (SELECT upstream_requests FROM grant_usage WHERE workspace_id = ? AND user_id = ? AND day = ?) AS g`,
        params: [workspaceId, day, workspaceId, userId, day],
      });
      return { workspace: num(r?.['w'] ?? 0), grant: num(r?.['g'] ?? 0) };
    },
    async listGrantUsage(range): Promise<GrantUsageRow[]> {
      const params: SqlValue[] = [range.fromDay, range.toDay];
      let where = 'g.day >= ? AND g.day <= ?';
      if (range.workspaceId !== undefined) {
        where += ' AND g.workspace_id = ?';
        params.push(range.workspaceId);
      }
      if (range.userId !== undefined) {
        where += ' AND g.user_id = ?';
        params.push(range.userId);
      }
      const rows = await all({
        sql: `SELECT g.workspace_id, g.user_id, u.name AS user_name, g.day, g.calls, g.upstream_requests
              FROM grant_usage g JOIN users u ON u.id = g.user_id
              WHERE ${where} ORDER BY g.day, g.workspace_id, g.user_id LIMIT ?`,
        params: [...params, USAGE_RANGE_LIMIT],
      });
      return rows.map((r) => ({
        workspaceId: str(r['workspace_id']),
        userId: str(r['user_id']),
        userName: str(r['user_name']),
        day: str(r['day']),
        calls: num(r['calls']),
        upstreamRequests: num(r['upstream_requests']),
      }));
    },
    async purgeAuthState(now, options = {}) {
      const grace = options.graceMs ?? DEAD_ROW_GRACE_MS;
      const limit = Math.max(1, Math.floor(options.limit ?? PURGE_CHUNK));
      const dead = now - grace;
      const oauthDead = now - (options.oauthGraceMs ?? OAUTH_DEAD_GRACE_MS);
      const unusedBefore = now - (options.unusedClientMs ?? OAUTH_UNUSED_CLIENT_MS);
      const idleBefore = now - (options.idleClientMs ?? OAUTH_IDLE_CLIENT_MS);
      const rotatedBefore = now - (options.rotatedKeepMs ?? OAUTH_ROTATED_KEEP_MS);
      // One batch: three bounded deletes, each walking an index or a small table.
      const results = await batch([
        {
          sql: 'DELETE FROM sessions WHERE id IN (SELECT id FROM sessions WHERE expires_at < ? OR revoked_at < ? LIMIT ?)',
          params: [dead, dead, limit],
        },
        {
          sql: 'DELETE FROM login_transactions WHERE state_hash IN (SELECT state_hash FROM login_transactions WHERE expires_at <= ? LIMIT ?)',
          params: [now, limit],
        },
        {
          sql: 'DELETE FROM setup_codes WHERE id IN (SELECT id FROM setup_codes WHERE expires_at < ? OR used_at < ? LIMIT ?)',
          params: [dead, dead, limit],
        },
        // ADR-0019: dead codes, expired tokens, connections ended a while ago (their tokens cascade), and
        // registrations that never led to a connection.
        {
          sql: 'DELETE FROM oauth_codes WHERE hash IN (SELECT hash FROM oauth_codes WHERE expires_at <= ? LIMIT ?)',
          params: [now, limit],
        },
        // Tokens past use: expired, rotated more than a week ago (reuse detection keeps them that long), or of a
        // revoked connection (which can mint nothing again; the connection row itself stays for the lists).
        {
          sql: `DELETE FROM oauth_tokens WHERE id IN (
                  SELECT id FROM oauth_tokens WHERE expires_at <= ? UNION
                  SELECT id FROM oauth_tokens WHERE rotated_at < ? UNION
                  SELECT t.id FROM oauth_tokens t JOIN oauth_connections c ON c.id = t.connection_id
                    WHERE c.revoked_at IS NOT NULL LIMIT ?)`,
          params: [now, rotatedBefore, limit],
        },
        {
          sql: `DELETE FROM oauth_connections WHERE id IN (
                  SELECT id FROM oauth_connections WHERE revoked_at < ? UNION
                  SELECT id FROM oauth_connections WHERE expires_at < ? LIMIT ?)`,
          params: [oauthDead, oauthDead, limit],
        },
        {
          sql: `DELETE FROM oauth_clients WHERE id IN (
                  SELECT id FROM oauth_clients c WHERE c.kind = 'dcr' AND c.created_at < ? AND c.last_used_at IS NULL
                    AND NOT EXISTS (SELECT 1 FROM oauth_connections o WHERE o.client_id = c.id) UNION
                  SELECT id FROM oauth_clients c WHERE c.kind = 'dcr' AND c.last_used_at < ?
                    AND NOT EXISTS (SELECT 1 FROM oauth_connections o WHERE o.client_id = c.id
                      AND o.revoked_at IS NULL AND o.expires_at > ?) LIMIT ?)`,
          params: [unusedBefore, idleBefore, now, limit],
        },
      ]);
      return {
        sessions: results[0]?.changes ?? 0,
        loginTransactions: results[1]?.changes ?? 0,
        setupCodes: results[2]?.changes ?? 0,
        oauthCodes: results[3]?.changes ?? 0,
        oauthTokens: results[4]?.changes ?? 0,
        oauthConnections: results[5]?.changes ?? 0,
        oauthClients: results[6]?.changes ?? 0,
      };
    },
    async purgeToolUsage(beforeDay, limit = PURGE_CHUNK) {
      const r = await run({
        sql: 'DELETE FROM tool_usage WHERE rowid IN (SELECT rowid FROM tool_usage WHERE day < ? LIMIT ?)',
        params: [beforeDay, Math.max(1, Math.floor(limit))],
      });
      return r.changes;
    },
    async takeUsage(workspaceId, day, n, quota): Promise<DailyUsage | undefined> {
      // One statement, so the check and the increment are atomic. The first-insert case is guarded by the SELECT's
      // WHERE (n above the quota inserts nothing); later takes by the upsert's WHERE.
      const r = await one({
        sql: `INSERT INTO usage (workspace_id, day, calls, upstream_requests)
              SELECT ?, ?, 0, ? WHERE ? <= ?
              ON CONFLICT (workspace_id, day) DO UPDATE SET
                upstream_requests = upstream_requests + excluded.upstream_requests
                WHERE upstream_requests + excluded.upstream_requests <= ?
              RETURNING calls, upstream_requests`,
        params: [workspaceId, day, n, n, quota, quota],
      });
      if (r === undefined || r === null) return undefined;
      return { workspaceId, day, calls: num(r['calls']), upstreamRequests: num(r['upstream_requests']) };
    },
    async getUsage(workspaceId, day): Promise<DailyUsage> {
      const r = await one({
        sql: 'SELECT calls, upstream_requests FROM usage WHERE workspace_id = ? AND day = ?',
        params: [workspaceId, day],
      });
      return {
        workspaceId,
        day,
        calls: num(r?.['calls'] ?? 0),
        upstreamRequests: num(r?.['upstream_requests'] ?? 0),
      };
    },
  };
  return storage;
}
