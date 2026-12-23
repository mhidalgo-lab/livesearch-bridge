// SPDX-License-Identifier: Apache-2.0
// Moving a `serve` database to a Worker (ADR-0016, P4-08). `exportBundle` reads a local database and seals it under a
// fresh transfer key; `importBundle` opens a bundle on an EMPTY database, validates all of it, re-seals each credential
// under the host's first master key and writes everything in one batch. Credentials are plain only inside the sealed
// bundle and in memory here. Nothing in this file logs or returns a key, and error messages never echo bundle values.
import {
  generateTransferKey,
  type KeyRing,
  MAX_LIVE_TOKENS_PER_USER,
  MAX_TRANSFER_CIPHERTEXT,
  open,
  openAdminKeyPair,
  openTransfer,
  SealError,
  seal,
  sealAdminKeyPair,
  sealTransfer,
  TOKEN_MAX_EXPIRY_DAYS,
  type TransferBundle,
  TransferError,
} from '@livesearch-bridge/auth';
import { type Clock, type Random, Secret, scopeProblems, uuidV4 } from '@livesearch-bridge/core';
import {
  type CredentialRow,
  type DeviceTokenRow,
  type GrantRow,
  type IdentityRow,
  type ImportInput,
  type MemberScopeRow,
  type NewAuditRow,
  type ScopeRow,
  type Storage,
  StorageConflictError,
  type UserRow,
  type WorkspaceRow,
} from '@livesearch-bridge/storage';
import { z } from 'zod';
import { AdminError, fromZod, invalid } from './errors.ts';
import * as S from './schemas.ts';

/**
 * Format version of the plaintext inside the sealed bundle (the envelope has its own, bound as associated data).
 * Version 2 adds `identities`; a version 1 bundle has none and still imports (the people sign in again with a setup code).
 */
export const PAYLOAD_VERSION = 2;
/**
 * Most statements one import may write. D1 counts every statement of a batch against the 1 000 queries an invocation of
 * the Free plan may make; the rest is headroom for the claim, the audit rows and the migration check.
 */
export const MAX_IMPORT_STATEMENTS = 900;

const DAY_MS = 86_400_000;
const ID = S.idParam;
const ms = z.number().int().min(0).max(9_007_199_254_740_991);
const msOrNull = ms.nullable();

const userRow = z.strictObject({
  id: ID,
  email: S.email.nullable(),
  name: S.displayName,
  role: S.roleSchema,
  disabledAt: msOrNull,
  createdAt: ms,
});
const storefrontCredentialRow = z.strictObject({
  id: ID,
  name: S.slugName,
  kind: z.literal('storefront-key'),
  /** The plain storefront key: present only inside the sealed bundle. */
  key: S.keyText,
  createdAt: ms,
  updatedAt: ms,
});
/** An admin key pair (ADR-0020) with both plain secrets: present only inside the sealed bundle. */
const adminCredentialRow = z.strictObject({
  id: ID,
  name: S.slugName,
  kind: z.literal('admin-key-pair'),
  gateway: z.enum(['production', 'sandbox']),
  apiKey: S.keyText,
  privateKey: S.privateKeyText,
  createdAt: ms,
  updatedAt: ms,
});
const credentialRow = z.discriminatedUnion('kind', [storefrontCredentialRow, adminCredentialRow]);
const scopeRow = z.strictObject({
  id: ID,
  name: S.slugName,
  config: S.scopeConfig,
  credentialId: ID.nullable(),
  /** Bundles written before the admin tier existed have no such field: none. */
  adminCredentialId: ID.nullable().default(null),
  /** "Allow writes" (ADR-0021). Written only when on, so a bundle that allows nothing still imports on older hosts. */
  adminWrites: z.boolean().optional(),
  createdAt: ms,
  updatedAt: ms,
});
/** A personal scope (ADR-0018) with its plain key: present only inside the sealed bundle. */
const memberScopeRow = z.strictObject({
  id: ID,
  userId: ID,
  name: S.slugName,
  config: S.commerceScopeConfig,
  key: S.keyText,
  createdAt: ms,
  updatedAt: ms,
});
const workspaceRow = z.strictObject({
  id: ID,
  name: S.slugName,
  mode: S.workspaceFields.mode,
  groups: S.workspaceFields.groups,
  tools: S.workspaceFields.tools,
  callBudget: S.workspaceFields.callBudget,
  dailyQuota: S.workspaceFields.dailyQuota,
  defaultScope: S.workspaceFields.defaultScope,
  /** Bundles written before personal scopes existed have no such field: off. */
  memberScopes: S.workspaceFields.memberScopes.default(false),
  /** The write policy (ADR-0021), written only when it is not `off`. */
  writePolicy: S.writePolicy.optional(),
  disabledAt: msOrNull,
  createdAt: ms,
  updatedAt: ms,
  scopeIds: z.array(ID).max(100),
});
const grantRow = z.strictObject({
  id: ID,
  workspaceId: ID,
  userId: ID,
  scopes: S.grantNarrowing.scopes,
  groups: S.grantNarrowing.groups,
  tools: S.grantNarrowing.tools,
  callBudget: S.grantNarrowing.callBudget,
  /** The grant's daily quota (ADR-0026), written only when set, so a bundle without one imports on older hosts. */
  dailyQuota: S.workspaceFields.dailyQuota.optional(),
  createdAt: ms,
});
const tokenRow = z.strictObject({
  id: ID,
  userId: ID,
  name: S.displayName,
  scope: S.tokenScope,
  prefix: z.string().regex(/^[a-z2-7]{8}$/),
  /** SHA-256 of the whole token, lower-case hex. The token itself is never in a bundle. */
  hash: z.string().regex(/^[0-9a-f]{64}$/),
  createdAt: ms,
  expiresAt: ms,
  lastUsedAt: msOrNull,
  revokedAt: msOrNull,
  /** Who issued it; null or absent: before this was recorded. */
  issuedBy: ID.nullable().optional(),
});

/** A sign-in identity (ADR-0017): which provider account is bound to a user. Never a session or a login in flight. */
const identityRow = z.strictObject({
  id: ID,
  userId: ID,
  provider: z.string().min(1).max(64),
  subject: z.string().min(1).max(512),
  createdAt: ms,
});

export const transferPayload = z.strictObject({
  payloadVersion: z.union([z.literal(1), z.literal(PAYLOAD_VERSION)]),
  exportedAt: ms,
  users: z.array(userRow).min(1).max(300),
  credentials: z.array(credentialRow).max(300),
  scopes: z.array(scopeRow).max(300),
  personalScopes: z.array(memberScopeRow).max(300).default([]),
  workspaces: z.array(workspaceRow).max(100),
  grants: z.array(grantRow).max(600),
  tokens: z.array(tokenRow).max(600),
  identities: z.array(identityRow).max(600).default([]),
});
export type TransferPayload = z.infer<typeof transferPayload>;

const statementCount = (p: TransferPayload): number =>
  p.users.length +
  p.credentials.length * 2 + // the row and its audit row
  p.scopes.length +
  p.personalScopes.length * 2 + // the row and its audit row
  p.workspaces.length +
  p.workspaces.reduce((n, w) => n + w.scopeIds.length, 0) +
  p.grants.length +
  p.tokens.length +
  p.identities.length +
  3;

/** Cross-record rules (unique values, references, an enabled owner). Returns our own sentence or undefined. */
function consistencyProblem(p: TransferPayload): string | undefined {
  const dup = (values: readonly (string | null)[]): boolean => {
    const seen = new Set<string>();
    for (const v of values) {
      if (v === null) continue;
      if (seen.has(v)) return true;
      seen.add(v);
    }
    return false;
  };
  const checks: Array<[string, readonly (string | null)[]]> = [
    ['user ids', p.users.map((x) => x.id)],
    ['user emails', p.users.map((x) => x.email)],
    ['credential ids', p.credentials.map((x) => x.id)],
    ['credential names', p.credentials.map((x) => x.name)],
    ['scope ids', p.scopes.map((x) => x.id)],
    ['scope names', p.scopes.map((x) => x.name)],
    // Credentials and personal scopes share one id space (key rotation walks both by id).
    ['credential and personal scope ids', [...p.credentials, ...p.personalScopes].map((x) => x.id)],
    ['personal scope names (one per user)', p.personalScopes.map((x) => `${x.userId}/${x.name}`)],
    ['workspace ids', p.workspaces.map((x) => x.id)],
    ['workspace names', p.workspaces.map((x) => x.name)],
    ['grant ids', p.grants.map((x) => x.id)],
    ['token ids', p.tokens.map((x) => x.id)],
    ['token prefixes', p.tokens.map((x) => x.prefix)],
    ['token hashes', p.tokens.map((x) => x.hash)],
    ['identity ids', p.identities.map((x) => x.id)],
    ['identities (one per provider and subject)', p.identities.map((x) => `${x.provider}/${x.subject}`)],
    ['identities (one per user and provider)', p.identities.map((x) => `${x.userId}/${x.provider}`)],
    ['grants (one per user and workspace)', p.grants.map((x) => `${x.workspaceId}/${x.userId}`)],
  ];
  for (const [what, values] of checks) if (dup(values)) return `The bundle repeats ${what}.`;
  const users = new Map(p.users.map((u) => [u.id, u]));
  const credentials = new Set(p.credentials.map((c) => c.id));
  const scopes = new Set(p.scopes.map((s) => s.id));
  const workspaces = new Set(p.workspaces.map((w) => w.id));
  if (p.scopes.some((s) => s.credentialId !== null && !credentials.has(s.credentialId))) {
    return 'A scope names a credential that is not in the bundle.';
  }
  // A storefront key is never an admin credential and the reverse (the database enforces it too).
  const kinds = new Map(p.credentials.map((c) => [c.id, c.kind]));
  for (const [i, s] of p.scopes.entries()) {
    if (s.credentialId !== null && kinds.get(s.credentialId) !== 'storefront-key') {
      return `scopes[${i}]: credentialId must name a storefront key.`;
    }
    if (s.adminCredentialId !== null) {
      if (kinds.get(s.adminCredentialId) !== 'admin-key-pair') {
        return `scopes[${i}]: adminCredentialId must name an admin key pair in the bundle.`;
      }
      if (s.config.api === 'optimizer') {
        return `scopes[${i}]: a Commerce Optimizer scope takes no adminCredentialId.`;
      }
    }
  }
  if (p.workspaces.some((w) => w.scopeIds.some((id) => !scopes.has(id)))) {
    return 'A workspace names a scope that is not in the bundle.';
  }
  if (p.grants.some((g) => !workspaces.has(g.workspaceId) || !users.has(g.userId))) {
    return 'A grant names a workspace or a user that is not in the bundle.';
  }
  if (p.identities.some((i) => !users.has(i.userId))) {
    return 'An identity names a user that is not in the bundle.';
  }
  const perUser = new Map<string, number>();
  for (const m of p.personalScopes) {
    if (!users.has(m.userId)) return 'A personal scope names a user that is not in the bundle.';
    perUser.set(m.userId, (perUser.get(m.userId) ?? 0) + 1);
  }
  if ([...perUser.values()].some((n) => n > S.MAX_MEMBER_SCOPES_PER_USER)) {
    return `personalScopes: a user holds more than ${S.MAX_MEMBER_SCOPES_PER_USER}.`;
  }
  for (const m of p.personalScopes) {
    if (scopeProblems({ name: m.name, ...m.config } as never).length > 0) {
      return 'A personal scope configuration is not valid.';
    }
  }
  const live = new Map<string, number>();
  for (const [i, t] of p.tokens.entries()) {
    const owner = users.get(t.userId);
    if (owner === undefined) return 'A token names a user that is not in the bundle.';
    if (t.scope === 'admin' && owner.role === 'member') return 'An admin token belongs to a member.';
    // The admin API's invariants (token creation): a lifetime of at most a year, and at most 20 live tokens a user.
    if (t.expiresAt > t.createdAt + TOKEN_MAX_EXPIRY_DAYS * DAY_MS) {
      return `tokens[${i}]: expiresAt is more than ${TOKEN_MAX_EXPIRY_DAYS} days after createdAt.`;
    }
    if (t.revokedAt === null && t.expiresAt > p.exportedAt) live.set(t.userId, (live.get(t.userId) ?? 0) + 1);
  }
  if ([...live.values()].some((n) => n > MAX_LIVE_TOKENS_PER_USER)) {
    return `tokens: a user holds more than ${MAX_LIVE_TOKENS_PER_USER} live tokens.`;
  }
  if (!p.users.some((u) => u.role === 'owner' && u.disabledAt === null)) {
    return 'The bundle has no enabled owner, so nobody could administer the new server.';
  }
  for (const s of p.scopes) {
    const problems = scopeProblems({ name: s.name, ...s.config } as never);
    if (problems.length > 0) return 'A scope configuration is not valid.';
  }
  // Scopes and credentials, as the admin scope routes apply it: a Commerce Optimizer scope has no credential, every
  // other scope needs one (and it must exist, checked above).
  for (const [i, s] of p.scopes.entries()) {
    if (s.config.api === 'optimizer' && s.credentialId !== null) {
      return `scopes[${i}]: a Commerce Optimizer scope takes no credentialId.`;
    }
    if (s.config.api !== 'optimizer' && s.credentialId === null) {
      return `scopes[${i}]: credentialId is required for this kind of scope.`;
    }
  }
  const scopeNameOf = new Map(p.scopes.map((s) => [s.id, s.name]));
  const scopeNamesByWorkspace = new Map(
    p.workspaces.map((w) => [w.id, new Set(w.scopeIds.map((id) => scopeNameOf.get(id) as string))]),
  );
  for (const [i, w] of p.workspaces.entries()) {
    const names = scopeNamesByWorkspace.get(w.id) as Set<string>;
    if (w.mode === 'pass-through' && (w.scopeIds.length > 0 || w.defaultScope !== null)) {
      return `workspaces[${i}]: a pass-through workspace has no scopeIds and no defaultScope.`;
    }
    if (w.defaultScope !== null && !names.has(w.defaultScope)) {
      return `workspaces[${i}]: defaultScope must be the name of one of its scopes.`;
    }
  }
  const workspaceById = new Map(p.workspaces.map((w) => [w.id, w]));
  for (const [i, g] of p.grants.entries()) {
    const w = workspaceById.get(g.workspaceId) as (typeof p.workspaces)[number];
    const names = scopeNamesByWorkspace.get(w.id) as Set<string>;
    if (g.scopes !== null) {
      if (w.mode === 'pass-through') return `grants[${i}]: a pass-through workspace has no scopes to narrow.`;
      if (g.scopes.some((n) => !names.has(n))) return `grants[${i}]: scopes must lie within the workspace.`;
    }
    if (g.groups?.some((x) => !w.groups.includes(x)))
      return `grants[${i}]: groups must lie within the workspace.`;
    if (g.tools !== null && w.tools !== null && g.tools.some((t) => !w.tools?.includes(t))) {
      return `grants[${i}]: tools must lie within the workspace.`;
    }
    if (g.callBudget !== null && g.callBudget > w.callBudget) {
      return `grants[${i}]: callBudget is higher than the workspace's.`;
    }
  }
  const n = statementCount(p);
  if (n > MAX_IMPORT_STATEMENTS) {
    return `The bundle is too large for one import (${n} writes; the limit is ${MAX_IMPORT_STATEMENTS}).`;
  }
  return undefined;
}

/** A refused import: `status` and a sentence of ours. */
export class TransferImportError extends AdminError {}

// ---- export ----------------------------------------------------------------------------------------------------

export class ExportError extends Error {
  override readonly name = 'ExportError';
}

export interface ExportResult {
  readonly bundle: TransferBundle;
  /** Shown or written once by the caller; never stored next to the bundle. */
  readonly transferKey: string;
  readonly counts: {
    users: number;
    credentials: number;
    scopes: number;
    personalScopes: number;
    workspaces: number;
    grants: number;
    tokens: number;
    identities: number;
  };
}

/**
 * Reads every row a move needs from a local database, opens the credentials with the local key ring and seals the lot
 * under a fresh transfer key. Revoked and expired device tokens are left out; the audit log is not exported, nor are
 * sessions, logins in flight or setup codes (people sign in again; their identities move, so they can).
 */
export async function exportBundle(
  deps: { readonly storage: Storage; readonly ring: KeyRing; readonly clock: Clock },
  options: { readonly transferKey?: string } = {},
): Promise<ExportResult> {
  const { storage, ring } = deps;
  const now = deps.clock.now();
  const [users, credentials, scopes, memberScopes, workspaces, grants, tokens, identityLists] =
    await Promise.all([
      storage.listUsers(),
      storage.listCredentials(),
      storage.listScopes(),
      storage.listMemberScopes(),
      storage.listWorkspaces(),
      storage.listGrants(),
      storage.listTokens(),
      storage.listUsers().then((all) => Promise.all(all.map((u) => storage.listIdentities(u.id)))),
    ]);
  const plainCredentials: TransferPayload['credentials'] = [];
  for (const c of credentials) {
    try {
      if (c.kind === 'admin-key-pair') {
        const pair = await openAdminKeyPair(ring, c.id, c.sealed);
        plainCredentials.push({
          id: c.id,
          name: c.name,
          kind: 'admin-key-pair',
          gateway: c.gateway ?? 'production',
          apiKey: pair.apiKey.reveal(),
          privateKey: pair.privateKey.reveal(),
          createdAt: c.createdAt,
          updatedAt: c.updatedAt,
        });
        continue;
      }
      const key = await open(ring, 'storefront-key', c.id, c.sealed);
      plainCredentials.push({
        id: c.id,
        name: c.name,
        kind: 'storefront-key',
        key: key.reveal(),
        createdAt: c.createdAt,
        updatedAt: c.updatedAt,
      });
    } catch (error) {
      if (error instanceof SealError) {
        throw new ExportError(
          `Credential "${c.name}" cannot be opened with the configured master keys (${error.code}). Fix LB_MASTER_KEY (all keys, old ones too) and try again.`,
        );
      }
      throw error;
    }
  }
  const plainPersonal: TransferPayload['personalScopes'] = [];
  for (const m of memberScopes) {
    try {
      const key = await open(ring, 'member-scope', m.id, m.sealed);
      plainPersonal.push({
        id: m.id,
        userId: m.userId,
        name: m.name,
        config: JSON.parse(m.config) as never,
        key: key.reveal(),
        createdAt: m.createdAt,
        updatedAt: m.updatedAt,
      });
    } catch (error) {
      if (error instanceof SealError) {
        throw new ExportError(
          `A personal scope of a user cannot be opened with the configured master keys (${error.code}). Fix LB_MASTER_KEY (all keys, old ones too) and try again.`,
        );
      }
      throw error;
    }
  }
  const candidate = {
    payloadVersion: PAYLOAD_VERSION,
    exportedAt: now,
    users: users.map((u) => ({
      id: u.id,
      email: u.email,
      name: u.name,
      role: u.role,
      disabledAt: u.disabledAt,
      createdAt: u.createdAt,
    })),
    credentials: plainCredentials,
    scopes: scopes.map((s) => ({
      id: s.id,
      name: s.name,
      config: JSON.parse(s.config) as unknown,
      credentialId: s.credentialId,
      adminCredentialId: s.adminCredentialId ?? null,
      ...(s.adminWrites === true ? { adminWrites: true } : {}),
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
    })),
    personalScopes: plainPersonal,
    workspaces: await Promise.all(
      workspaces.map(async (w) => ({
        id: w.id,
        name: w.name,
        mode: w.mode,
        groups: [...w.groups],
        tools: w.tools === null ? null : [...w.tools],
        callBudget: w.callBudget,
        dailyQuota: w.dailyQuota,
        defaultScope: w.defaultScope,
        memberScopes: w.memberScopes,
        ...(w.writePolicy === undefined || w.writePolicy === 'off' ? {} : { writePolicy: w.writePolicy }),
        disabledAt: w.disabledAt,
        createdAt: w.createdAt,
        updatedAt: w.updatedAt,
        scopeIds: await storage.workspaceScopeIds(w.id),
      })),
    ),
    grants: grants.map((g) => ({
      id: g.id,
      workspaceId: g.workspaceId,
      userId: g.userId,
      scopes: g.scopes === null ? null : [...g.scopes],
      groups: g.groups === null ? null : [...g.groups],
      tools: g.tools === null ? null : [...g.tools],
      callBudget: g.callBudget,
      ...(g.dailyQuota == null ? {} : { dailyQuota: g.dailyQuota }),
      createdAt: g.createdAt,
    })),
    tokens: tokens
      .filter((t) => t.revokedAt === null && t.expiresAt > now)
      .map((t) => ({
        id: t.id,
        userId: t.userId,
        name: t.name,
        scope: t.scope,
        prefix: t.prefix,
        hash: t.hash,
        createdAt: t.createdAt,
        expiresAt: t.expiresAt,
        lastUsedAt: t.lastUsedAt,
        revokedAt: t.revokedAt,
        issuedBy: t.issuedBy ?? null,
      })),
    identities: identityLists.flat().map((i) => ({
      id: i.id,
      userId: i.userId,
      provider: i.provider,
      subject: i.subject,
      createdAt: i.createdAt,
    })),
  };
  // The same schema and rules the importer applies, so a database the Worker would refuse is refused here, early.
  const parsed = transferPayload.safeParse(candidate);
  if (!parsed.success) {
    throw new ExportError(`This database cannot be exported: ${fromZod(parsed.error, 'data').message}`);
  }
  const problem = consistencyProblem(parsed.data);
  if (problem !== undefined) throw new ExportError(`This database cannot be exported: ${problem}`);
  const transferKey = options.transferKey ?? generateTransferKey();
  const bundle = await sealTransfer(JSON.stringify(parsed.data), transferKey);
  if (bundle.ciphertext.length > MAX_TRANSFER_CIPHERTEXT) {
    throw new ExportError('This database is too large for one bundle.');
  }
  return {
    bundle,
    transferKey,
    counts: {
      users: parsed.data.users.length,
      credentials: parsed.data.credentials.length,
      scopes: parsed.data.scopes.length,
      personalScopes: parsed.data.personalScopes.length,
      workspaces: parsed.data.workspaces.length,
      grants: parsed.data.grants.length,
      tokens: parsed.data.tokens.length,
      identities: parsed.data.identities.length,
    },
  };
}

// ---- import ----------------------------------------------------------------------------------------------------

export interface ImportDeps {
  readonly storage: Pick<Storage, 'importAll'>;
  /** The host's key ring: credentials are sealed under its first key. */
  readonly ring: KeyRing;
  readonly clock: Clock;
  readonly random: Random;
}

export type ImportResult = z.infer<typeof S.bootstrapImportResult>;

/**
 * Opens `bundle` with `transferKey` and writes it to an empty database in one batch. Throws `AdminError` (400 for a
 * bundle or key that is wrong, 409 when the database already has users). Device tokens keep their hash, so they work.
 */
export async function importBundle(
  deps: ImportDeps,
  bundle: unknown,
  transferKey: string,
): Promise<ImportResult> {
  let text: string;
  try {
    text = await openTransfer(bundle, transferKey);
  } catch (error) {
    if (error instanceof TransferError) throw invalid(error.message);
    throw error;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw invalid('The bundle does not hold valid data.');
  }
  const parsed = transferPayload.safeParse(raw);
  if (!parsed.success) throw fromZod(parsed.error, 'bundle');
  const p = parsed.data;
  const problem = consistencyProblem(p);
  if (problem !== undefined) throw invalid(problem);

  const now = deps.clock.now();
  const requestId = uuidV4(deps.random);
  const claim = uuidV4(deps.random);
  const credentials: CredentialRow[] = [];
  for (const c of p.credentials) {
    const admin = c.kind === 'admin-key-pair';
    credentials.push({
      id: c.id,
      name: c.name,
      kind: c.kind,
      gateway: c.kind === 'admin-key-pair' ? c.gateway : null,
      // Bound to the record id exactly like a credential created through the admin API.
      sealed:
        c.kind === 'admin-key-pair'
          ? await sealAdminKeyPair(deps.ring, c.id, c)
          : await seal(deps.ring, 'storefront-key', c.id, c.key),
      hint: new Secret(admin ? c.apiKey : c.key).hint(),
      // The new host has not checked the key yet.
      status: 'unknown',
      statusCode: null,
      checkedAt: null,
      createdAt: c.createdAt,
      updatedAt: c.updatedAt,
    });
  }
  const personal: MemberScopeRow[] = [];
  for (const m of p.personalScopes) {
    personal.push({
      id: m.id,
      userId: m.userId,
      name: m.name,
      config: JSON.stringify(m.config),
      // Bound to the record id exactly like a personal scope created through the admin API.
      sealed: await seal(deps.ring, 'member-scope', m.id, m.key),
      hint: new Secret(m.key).hint(),
      status: 'unknown',
      statusCode: null,
      checkedAt: null,
      createdAt: m.createdAt,
      updatedAt: m.updatedAt,
    });
  }
  const users: UserRow[] = p.users;
  const scopes: ScopeRow[] = p.scopes.map((s) => ({
    id: s.id,
    name: s.name,
    config: JSON.stringify(s.config),
    credentialId: s.credentialId,
    adminCredentialId: s.adminCredentialId,
    // Allowing writes is a deliberate act of the owner of the host they happen on: an import never carries it over.
    adminWrites: false,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
  }));
  const workspaces = p.workspaces.map(({ scopeIds, ...row }) => ({
    row: { ...row, writePolicy: 'off' } as WorkspaceRow,
    scopeIds,
  }));
  const turnedOff = {
    workspaces: p.workspaces.filter((w) => w.writePolicy !== undefined && w.writePolicy !== 'off').length,
    scopes: p.scopes.filter((s) => s.adminWrites === true).length,
  };
  const grants: GrantRow[] = p.grants.map(({ dailyQuota, ...g }) => ({
    ...g,
    ...(dailyQuota == null ? {} : { dailyQuota }),
  }));
  const tokens: DeviceTokenRow[] = p.tokens;
  const identities: IdentityRow[] = p.identities;
  const audited = (name: string, target: string | null): NewAuditRow => ({
    at: now,
    requestId,
    userId: null,
    tokenId: null,
    workspaceId: null,
    scopes: [],
    action: 'admin',
    name,
    target,
    argNames: [],
    upstreamRequests: 0,
    durationMs: 0,
    outcome: 'ok',
    keyFingerprint: null,
  });
  const input: ImportInput = {
    claim,
    users,
    credentials,
    scopes,
    memberScopes: personal,
    workspaces,
    grants,
    tokens,
    identities,
    audits: [
      audited('database.import', null),
      ...credentials.map((c) =>
        audited(c.kind === 'admin-key-pair' ? 'admin-credential.create' : 'credential.create', c.id),
      ),
      ...personal.map((m) => audited('member-scope.create', m.id)),
    ],
  };
  try {
    await deps.storage.importAll(input);
  } catch (error) {
    if (error instanceof StorageConflictError) {
      throw new TransferImportError(409, 'LB_ADMIN_CONFLICT', 'This server is already initialised.');
    }
    throw error;
  }
  return {
    imported: {
      users: users.length,
      credentials: credentials.length,
      scopes: scopes.length,
      personalScopes: personal.length,
      workspaces: workspaces.length,
      grants: grants.length,
      tokens: tokens.length,
      identities: identities.length,
    },
    sealedUnder: deps.ring.sealingKid,
    ...(turnedOff.workspaces + turnedOff.scopes > 0 ? { writesTurnedOff: turnedOff } : {}),
  };
}
