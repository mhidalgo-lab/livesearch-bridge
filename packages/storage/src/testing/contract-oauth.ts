// SPDX-License-Identifier: Apache-2.0
// The OAuth part of the storage contract (ADR-0019): clients, codes, connections, tokens and their purge. Called from
// `storageContract`.
import { expect, it } from 'vitest';
import { migrate } from '../migrations.ts';
import type {
  Audited,
  NewAuditRow,
  OAuthClientRow,
  OAuthCodeRow,
  OAuthConnectionRow,
  OAuthExchangeInput,
  OAuthTokenRow,
  SqlDriver,
  Storage,
  UserRow,
  WorkspaceRow,
} from '../types.ts';
import { StorageGuardError, StorageNotFoundError } from '../types.ts';

const T0 = 1_800_000_000_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;

const auditRow = (name: string, over: Partial<NewAuditRow> = {}): NewAuditRow => ({
  at: T0,
  requestId: `req-${name}`,
  userId: null,
  tokenId: null,
  workspaceId: null,
  scopes: [],
  action: 'auth',
  name,
  target: null,
  argNames: [],
  upstreamRequests: 0,
  durationMs: 1,
  outcome: 'ok',
  keyFingerprint: null,
  ...over,
});
const audit = (name: string, over: Partial<NewAuditRow> = {}): Audited => ({ audit: auditRow(name, over) });

const user = (id: string, over: Partial<UserRow> = {}): UserRow => ({
  id,
  email: `${id}@example.test`,
  name: `User ${id}`,
  role: 'member',
  disabledAt: null,
  createdAt: T0,
  ...over,
});
const workspace = (id: string): WorkspaceRow => ({
  id,
  name: `ws-${id}`,
  mode: 'stored',
  groups: ['catalog'],
  tools: null,
  callBudget: 20,
  dailyQuota: null,
  defaultScope: null,
  memberScopes: false,
  disabledAt: null,
  createdAt: T0,
  updatedAt: T0,
});
const client = (id: string, over: Partial<OAuthClientRow> = {}): OAuthClientRow => ({
  id,
  kind: id.startsWith('lbc_') ? 'dcr' : 'cimd',
  name: `Client ${id}`,
  redirectUris: ['https://app.example.test/callback'],
  authMethod: 'none',
  secretHash: null,
  createdAt: T0,
  updatedAt: T0,
  lastUsedAt: null,
  grantTypes: ['authorization_code', 'refresh_token'],
  approvedAt: null,
  ...over,
});
const code = (hash: string, over: Partial<OAuthCodeRow> = {}): OAuthCodeRow => ({
  hash,
  clientId: 'https://app.example.test/client.json',
  userId: 'u1',
  workspaceId: 'w1',
  redirectUri: 'https://app.example.test/callback',
  resource: 'https://bridge.example.test/mcp/ws-w1',
  challenge: 'c'.repeat(43),
  createdAt: T0,
  expiresAt: T0 + 120_000,
  ...over,
});

type Body = (s: Storage, driver: SqlDriver) => Promise<void>;
type WithStorage = (body: Body, options?: { migrated?: boolean }) => Promise<void>;

const CIMD = 'https://app.example.test/client.json';
let serial = 0;
const prefixOf = (n: number): string => String(n).padStart(8, '0');

/** A connection, its access and refresh tokens, for (user, client, workspace). */
function exchange(
  userId: string,
  clientId: string,
  workspaceId: string,
  over: { now?: number; cap?: number; codeHash?: string } = {},
): OAuthExchangeInput & { connection: OAuthConnectionRow; refresh: OAuthTokenRow } {
  const now = over.now ?? T0;
  const n = ++serial;
  const connection: OAuthConnectionRow = {
    id: `c${n}`,
    userId,
    clientId,
    workspaceId,
    clientName: 'Client',
    createdAt: now,
    lastUsedAt: null,
    expiresAt: now + 90 * DAY,
    revokedAt: null,
    revokedReason: null,
    codeHash: over.codeHash ?? `code-${n}`,
  };
  const token = (kind: OAuthTokenRow['kind'], k: number): OAuthTokenRow => ({
    id: `t${n}-${kind}`,
    connectionId: connection.id,
    kind,
    prefix: prefixOf(n * 10 + k),
    hash: `hash-${n}-${kind}`,
    createdAt: now,
    expiresAt: now + (kind === 'access' ? HOUR : 30 * DAY),
    rotatedAt: null,
    replacedBy: null,
    graceBy: null,
    revokedAt: null,
  });
  return {
    connection,
    access: token('access', 1),
    refresh: token('refresh', 2),
    cap: over.cap ?? 10,
    now,
    audit: auditRow('oauth.token', { userId, workspaceId, connectionId: connection.id }),
  };
}

export function oauthContract(withStorage: WithStorage): void {
  const test = (title: string, body: Body): void => {
    it(`oauth (ADR-0019): ${title}`, () => withStorage(body));
  };

  /** Users u1..uN, workspaces w1..wM and the CIMD client. */
  const seed = async (s: Storage, users = 1, workspaces = 1): Promise<void> => {
    for (let i = 1; i <= users; i++) await s.createUser(user(`u${i}`), audit('user.create'));
    for (let i = 1; i <= workspaces; i++) await s.createWorkspace(workspace(`w${i}`), [], audit('ws.create'));
    await s.insertOAuthCode(code('seed-code'), { client: client(CIMD) });
  };

  it('oauth (ADR-0019): upgrades a version 7 database with users and audit rows', () =>
    withStorage(
      async (s, d) => {
        expect(await migrate(d, { target: 7 })).toBe(7);
        await d.run({
          sql: 'INSERT INTO users (id, email, name, role, disabled_at, created_at) VALUES (?, ?, ?, ?, ?, ?)',
          params: ['u1', 'u1@example.test', 'U1', 'owner', null, T0],
        });
        await d.run({
          sql: `INSERT INTO audit (at, request_id, user_id, token_id, workspace_id, scopes, action, name, target,
                  arg_names, upstream_requests, duration_ms, outcome, key_fingerprint, session_id)
                VALUES (?, 'r', 'u1', NULL, NULL, '[]', 'admin', 'old', NULL, '[]', 0, 1, 'ok', NULL, NULL)`,
          params: [T0],
        });
        expect(await s.migrate()).toBeGreaterThanOrEqual(8);
        const [row] = await s.queryAudit({ limit: 10 });
        expect(row?.name).toBe('old');
        expect(row?.connectionId).toBeNull();
        await s.createWorkspace(workspace('w1'), [], audit('ws.create'));
        await s.insertOAuthCode(code('h1'), { client: client(CIMD) });
        expect((await s.exchangeOAuthCode(exchange('u1', CIMD, 'w1'))).ok).toBe(true);
      },
      { migrated: false },
    ));

  test('a code is stored with its CIMD client, consumed once, and not after expiry', async (s) => {
    await seed(s);
    expect((await s.getOAuthClient(CIMD))?.kind).toBe('cimd');
    await s.insertOAuthCode(code('h1'), { audit: audit('oauth.consent') });
    const [a, b] = await Promise.all([s.consumeOAuthCode('h1', T0 + 1), s.consumeOAuthCode('h1', T0 + 1)]);
    expect([a, b].filter((x) => x !== undefined)).toHaveLength(1);
    expect((a ?? b)?.challenge).toBe('c'.repeat(43));
    expect(await s.consumeOAuthCode('h1', T0 + 2)).toBeUndefined();
    await s.insertOAuthCode(code('h2'));
    expect(await s.consumeOAuthCode('h2', T0 + 120_000)).toBeUndefined();
    expect((await s.queryAudit({ name: 'oauth.consent' })).length).toBe(1);
  });

  test('the CIMD upsert refreshes name and redirect URIs but never turns a client into another kind', async (s) => {
    await seed(s);
    await s.insertOAuthCode(code('h1'), {
      client: client(CIMD, { name: 'Renamed', redirectUris: ['http://127.0.0.1/cb'], updatedAt: T0 + 5 }),
    });
    const c = await s.getOAuthClient(CIMD);
    expect(c?.name).toBe('Renamed');
    expect(c?.redirectUris).toEqual(['http://127.0.0.1/cb']);
    expect(c?.createdAt).toBe(T0);
    await s.registerOAuthClient(client('lbc_x', { name: 'Registered' }), 10, audit('oauth.register'));
    await s.insertOAuthCode(code('h2', { clientId: 'lbc_x' }), {
      client: client('lbc_x', { kind: 'cimd', name: 'Hijack' }),
    });
    const r = await s.getOAuthClient('lbc_x');
    expect(r?.kind).toBe('dcr');
    expect(r?.name).toBe('Registered');
  });

  test('an exchange creates a connection and two tokens; the token lookup returns its connection and user', async (s) => {
    await seed(s);
    const x = exchange('u1', CIMD, 'w1');
    expect(await s.exchangeOAuthCode(x)).toEqual({ ok: true });
    const found = await s.findOAuthToken(x.access.prefix);
    expect(found?.token.kind).toBe('access');
    expect(found?.connection.workspaceId).toBe('w1');
    expect(found?.user.id).toBe('u1');
    expect((await s.findOAuthToken(x.refresh.prefix))?.token.kind).toBe('refresh');
    expect(await s.findOAuthToken('zzzzzzzz')).toBeUndefined();
    expect((await s.getOAuthClient(CIMD))?.lastUsedAt).toBe(T0);
    const [row] = await s.queryAudit({ name: 'oauth.token' });
    expect(row?.connectionId).toBe(x.connection.id);
    expect(await s.countLiveOAuthConnections('u1', T0)).toBe(1);
  });

  test('a new exchange for the same client and workspace replaces the live connection and revokes its tokens', async (s) => {
    await seed(s);
    const first = exchange('u1', CIMD, 'w1');
    await s.exchangeOAuthCode(first);
    const second = exchange('u1', CIMD, 'w1', { now: T0 + 10 });
    expect((await s.exchangeOAuthCode(second)).ok).toBe(true);
    const old = await s.getOAuthConnection(first.connection.id);
    expect(old?.revokedAt).toBe(T0 + 10);
    expect(old?.revokedReason).toBe('replaced');
    expect((await s.findOAuthToken(first.access.prefix))?.token.revokedAt).toBe(T0 + 10);
    expect((await s.findLiveOAuthConnection('u1', CIMD, 'w1', T0 + 10))?.id).toBe(second.connection.id);
    expect(await s.countLiveOAuthConnections('u1', T0 + 10)).toBe(1);
  });

  test('the cap is checked inside the exchange; a replacement at the cap is allowed', async (s) => {
    await seed(s, 1, 4);
    for (let w = 1; w <= 3; w++)
      expect((await s.exchangeOAuthCode(exchange('u1', CIMD, `w${w}`, { cap: 3 }))).ok).toBe(true);
    expect(await s.exchangeOAuthCode(exchange('u1', CIMD, 'w4', { cap: 3 }))).toEqual({
      ok: false,
      reason: 'cap',
    });
    expect((await s.exchangeOAuthCode(exchange('u1', CIMD, 'w2', { cap: 3 }))).ok).toBe(true);
    expect(await s.countLiveOAuthConnections('u1', T0)).toBe(3);
    // Nothing of a refused exchange was written.
    expect((await s.queryAudit({ name: 'oauth.token' })).length).toBe(4);
  });

  test('two parallel exchanges at one below the cap: exactly one lands', async (s) => {
    await seed(s, 1, 3);
    await s.exchangeOAuthCode(exchange('u1', CIMD, 'w1', { cap: 2 }));
    const results = await Promise.all([
      s.exchangeOAuthCode(exchange('u1', CIMD, 'w2', { cap: 2 })),
      s.exchangeOAuthCode(exchange('u1', CIMD, 'w3', { cap: 2 })),
    ]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(await s.countLiveOAuthConnections('u1', T0)).toBe(2);
  });

  test('a disabled user gets no connection', async (s) => {
    await seed(s);
    await s.updateUser('u1', { disabledAt: T0 }, audit('user.disable'));
    expect(await s.exchangeOAuthCode(exchange('u1', CIMD, 'w1'))).toEqual({ ok: false, reason: 'user' });
  });

  test('a code presented again revokes the connection issued from it', async (s) => {
    await seed(s);
    const x = exchange('u1', CIMD, 'w1', { codeHash: 'used-code' });
    await s.exchangeOAuthCode(x);
    expect(await s.revokeOAuthConnectionByCode('used-code', T0 + 5, audit('oauth.code.reused'))).toBe(1);
    const c = await s.getOAuthConnection(x.connection.id);
    expect(c?.revokedReason).toBe('code-reuse');
    expect((await s.findOAuthToken(x.refresh.prefix))?.token.revokedAt).toBe(T0 + 5);
    expect(await s.revokeOAuthConnectionByCode('used-code', T0 + 6, audit('oauth.code.reused'))).toBe(0);
    expect((await s.queryAudit({ name: 'oauth.code.reused' })).length).toBe(1);
  });

  test('refresh rotation: of two parallel uses exactly one wins and only the winner inserts tokens', async (s) => {
    await seed(s);
    const x = exchange('u1', CIMD, 'w1');
    await s.exchangeOAuthCode(x);
    const next = (n: number): { access: OAuthTokenRow; refresh: OAuthTokenRow } => ({
      access: { ...x.access, id: `ra${n}`, prefix: prefixOf(900 + n), createdAt: T0 + 1 },
      refresh: { ...x.refresh, id: `rr${n}`, prefix: prefixOf(950 + n), createdAt: T0 + 1 },
    });
    const a = next(1);
    const b = next(2);
    const won = await Promise.all([
      s.rotateOAuthRefresh({ refreshId: x.refresh.id, ...a, now: T0 + 1 }),
      s.rotateOAuthRefresh({ refreshId: x.refresh.id, ...b, now: T0 + 1 }),
    ]);
    expect(won.filter(Boolean)).toHaveLength(1);
    const winner = won[0] ? a : b;
    const loser = won[0] ? b : a;
    expect((await s.findOAuthToken(winner.refresh.prefix))?.token.id).toBe(winner.refresh.id);
    expect(await s.findOAuthToken(loser.refresh.prefix)).toBeUndefined();
    expect(await s.findOAuthToken(loser.access.prefix)).toBeUndefined();
    const used = await s.findOAuthToken(x.refresh.prefix);
    expect(used?.token.rotatedAt).toBe(T0 + 1);
    expect(used?.token.replacedBy).toBe(winner.refresh.id);
    expect((await s.getOAuthConnection(x.connection.id))?.lastUsedAt).toBe(T0 + 1);
    // A rotated token never rotates again.
    expect(await s.rotateOAuthRefresh({ refreshId: x.refresh.id, ...next(3), now: T0 + 2 })).toBe(false);
  });

  test('refresh rotation refuses an expired token and a revoked or expired connection', async (s) => {
    await seed(s);
    const x = exchange('u1', CIMD, 'w1');
    await s.exchangeOAuthCode(x);
    const fresh = (n: number) => ({
      access: { ...x.access, id: `fa${n}`, prefix: prefixOf(800 + n) },
      refresh: { ...x.refresh, id: `fr${n}`, prefix: prefixOf(850 + n) },
    });
    expect(await s.rotateOAuthRefresh({ refreshId: x.refresh.id, ...fresh(1), now: T0 + 30 * DAY })).toBe(
      false,
    );
    expect(await s.rotateOAuthRefresh({ refreshId: x.access.id, ...fresh(2), now: T0 + 1 })).toBe(false);
    await s.revokeOAuthConnection(x.connection.id, 'user', T0 + 1, audit('oauth.connection.revoke'));
    expect(await s.rotateOAuthRefresh({ refreshId: x.refresh.id, ...fresh(3), now: T0 + 2 })).toBe(false);
  });

  test('revoking a connection keeps the first reason and revokes its tokens; a missing id is not found', async (s) => {
    await seed(s);
    const x = exchange('u1', CIMD, 'w1');
    await s.exchangeOAuthCode(x);
    await s.revokeOAuthConnection(x.connection.id, 'admin', T0 + 1, audit('oauth.connection.revoke'));
    await s.revokeOAuthConnection(x.connection.id, 'user', T0 + 2, audit('oauth.connection.revoke'));
    const c = await s.getOAuthConnection(x.connection.id);
    expect(c?.revokedAt).toBe(T0 + 1);
    expect(c?.revokedReason).toBe('admin');
    expect((await s.findOAuthToken(x.access.prefix))?.token.revokedAt).toBe(T0 + 1);
    await expect(
      s.revokeOAuthConnection('nope', 'user', T0, audit('oauth.connection.revoke')),
    ).rejects.toBeInstanceOf(StorageNotFoundError);
  });

  test('disabling a user revokes their connections and tokens; revoking all counts them', async (s) => {
    await seed(s, 2, 2);
    const a = exchange('u1', CIMD, 'w1');
    const b = exchange('u2', CIMD, 'w1');
    await s.exchangeOAuthCode(a);
    await s.exchangeOAuthCode(b);
    await s.exchangeOAuthCode(exchange('u2', CIMD, 'w2'));
    await s.updateUser('u1', { disabledAt: T0 + 3 }, audit('user.disable', { at: T0 + 3 }));
    expect((await s.getOAuthConnection(a.connection.id))?.revokedReason).toBe('user-disabled');
    expect((await s.findOAuthToken(a.access.prefix))?.token.revokedAt).toBe(T0 + 3);
    expect((await s.getOAuthConnection(b.connection.id))?.revokedAt).toBeNull();
    expect(
      await s.revokeUserOAuthConnections('u2', 'admin', T0 + 4, audit('oauth.connection.revoke-all')),
    ).toBe(2);
    expect(await s.countLiveOAuthConnections('u2', T0 + 4)).toBe(0);
  });

  test('connections, tokens and codes go with their user, workspace or client', async (s) => {
    await seed(s, 2, 2);
    const a = exchange('u1', CIMD, 'w1');
    const b = exchange('u2', CIMD, 'w2');
    await s.exchangeOAuthCode(a);
    await s.exchangeOAuthCode(b);
    await s.registerOAuthClient(client('lbc_y'), 10, audit('oauth.register'));
    const c = exchange('u2', 'lbc_y', 'w1');
    await s.exchangeOAuthCode(c);
    await s.insertOAuthCode(code('h-u1'));
    await s.deleteUser('u1', audit('user.delete'));
    expect(await s.getOAuthConnection(a.connection.id)).toBeUndefined();
    expect(await s.findOAuthToken(a.access.prefix)).toBeUndefined();
    expect(await s.consumeOAuthCode('h-u1', T0)).toBeUndefined();
    await s.deleteWorkspace('w2', audit('ws.delete'));
    expect(await s.getOAuthConnection(b.connection.id)).toBeUndefined();
    expect(await s.findOAuthToken(b.refresh.prefix)).toBeUndefined();
    await s.deleteOAuthClient('lbc_y', audit('oauth.client.delete'));
    expect(await s.getOAuthConnection(c.connection.id)).toBeUndefined();
    await expect(s.deleteOAuthClient('lbc_y', audit('oauth.client.delete'))).rejects.toBeInstanceOf(
      StorageNotFoundError,
    );
  });

  test('registration is capped inside the insert, also for parallel registrations', async (s) => {
    await s.registerOAuthClient(client('lbc_1'), 2, audit('oauth.register'));
    const results = await Promise.allSettled([
      s.registerOAuthClient(client('lbc_2'), 2, audit('oauth.register')),
      s.registerOAuthClient(client('lbc_3'), 2, audit('oauth.register')),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const refused = results.find((r) => r.status === 'rejected');
    expect(refused?.status === 'rejected' && refused.reason).toBeInstanceOf(StorageGuardError);
    expect(await s.countOAuthClients('dcr')).toBe(2);
    expect((await s.queryAudit({ name: 'oauth.register' })).length).toBe(2);
  });

  test('registrations in a recent window are capped inside the insert', async (s) => {
    const recent = { since: 0, max: 2 };
    await s.registerOAuthClient(client('lbc_r1'), 10, audit('oauth.register'), { recent });
    await s.registerOAuthClient(client('lbc_r2'), 10, audit('oauth.register'), { recent });
    await expect(
      s.registerOAuthClient(client('lbc_r3'), 10, audit('oauth.register'), { recent }),
    ).rejects.toBeInstanceOf(StorageGuardError);
    // A window that starts after those rows admits again.
    await s.registerOAuthClient(client('lbc_r4'), 10, audit('oauth.register'), {
      recent: { since: Number.MAX_SAFE_INTEGER, max: 2 },
    });
    expect(await s.countOAuthClients('dcr')).toBe(3);
  });

  test('a confidential client keeps its secret hash', async (s) => {
    await s.registerOAuthClient(
      client('lbc_conf', { authMethod: 'client_secret_basic', secretHash: 'f'.repeat(64) }),
      10,
      audit('oauth.register'),
    );
    const c = await s.getOAuthClient('lbc_conf');
    expect(c?.authMethod).toBe('client_secret_basic');
    expect(c?.secretHash).toBe('f'.repeat(64));
  });

  test('lists: connections by user, members-or-self and live; clients with live counts', async (s) => {
    await seed(s, 3, 3);
    await s.updateUser('u3', { role: 'admin' }, audit('user.promote'));
    await s.exchangeOAuthCode(exchange('u1', CIMD, 'w1', { now: T0 + 1 }));
    await s.exchangeOAuthCode(exchange('u1', CIMD, 'w2', { now: T0 + 2 }));
    const r = exchange('u2', CIMD, 'w1', { now: T0 + 3 });
    await s.exchangeOAuthCode(r);
    await s.exchangeOAuthCode(exchange('u3', CIMD, 'w3', { now: T0 + 4 }));
    await s.revokeOAuthConnection(r.connection.id, 'user', T0 + 5, audit('oauth.connection.revoke'));

    const mine = await s.listOAuthConnectionsPage({ userId: 'u1' });
    expect(mine.items.map((c) => c.workspaceName)).toEqual(['ws-w1', 'ws-w2']);
    expect(mine.items[0]?.clientKind).toBe('cimd');
    expect(mine.items[0]?.userEmail).toBe('u1@example.test');
    expect(mine.more).toBe(false);

    const live = await s.listOAuthConnectionsPage({ liveAt: T0 + 5 });
    expect(live.items.map((c) => c.userId)).toEqual(['u1', 'u1', 'u3']);
    const admin = await s.listOAuthConnectionsPage({ memberOrSelf: 'u3' });
    expect(admin.items.map((c) => c.userId).sort()).toEqual(['u1', 'u1', 'u2', 'u3']);
    await s.updateUser('u2', { role: 'admin' }, audit('user.promote'));
    const admin2 = await s.listOAuthConnectionsPage({ memberOrSelf: 'u3' });
    expect(admin2.items.map((c) => c.userId)).toEqual(['u1', 'u1', 'u3']);

    const first = await s.listOAuthConnectionsPage({}, { limit: 2 });
    expect(first.more).toBe(true);
    const last = first.items[first.items.length - 1];
    if (last === undefined) throw new Error('no page');
    const second = await s.listOAuthConnectionsPage({}, { after: `${last.createdAt}:${last.id}`, limit: 2 });
    expect(second.items.map((c) => c.userId)).toEqual(['u2', 'u3']);

    await s.registerOAuthClient(client('lbc_z'), 10, audit('oauth.register'));
    const clients = await s.listOAuthClientsPage({}, T0 + 5);
    expect(clients.items.map((c) => [c.id, c.liveConnections])).toEqual([
      [CIMD, 3],
      ['lbc_z', 0],
    ]);
    expect((await s.listOAuthClientsPage({ kind: 'dcr' }, T0)).items.map((c) => c.id)).toEqual(['lbc_z']);
    expect(await s.countOAuthClients()).toBe(2);
  });

  test('last used is written at most once per interval', async (s) => {
    await seed(s);
    const x = exchange('u1', CIMD, 'w1');
    await s.exchangeOAuthCode(x);
    await s.touchOAuthConnection(x.connection.id, T0 + 1000, 60_000);
    expect((await s.getOAuthConnection(x.connection.id))?.lastUsedAt).toBe(T0 + 1000);
    await s.touchOAuthConnection(x.connection.id, T0 + 2000, 60_000);
    expect((await s.getOAuthConnection(x.connection.id))?.lastUsedAt).toBe(T0 + 1000);
    await s.touchOAuthConnection(x.connection.id, T0 + 70_000, 60_000);
    expect((await s.getOAuthConnection(x.connection.id))?.lastUsedAt).toBe(T0 + 70_000);
  });

  test('the purge removes dead codes, expired tokens, old connections and unused registrations, bounded', async (s) => {
    await seed(s, 1, 3);
    await s.insertOAuthCode(code('dead1'));
    await s.insertOAuthCode(code('dead2'));
    await s.insertOAuthCode(code('alive', { expiresAt: T0 + 10 * DAY }));
    const old = exchange('u1', CIMD, 'w1');
    await s.exchangeOAuthCode(old);
    await s.revokeOAuthConnection(old.connection.id, 'user', T0 + 1, audit('oauth.connection.revoke'));
    const keep = exchange('u1', CIMD, 'w2');
    await s.exchangeOAuthCode(keep);
    await s.registerOAuthClient(client('lbc_unused'), 10, audit('oauth.register'));
    await s.registerOAuthClient(client('lbc_used'), 10, audit('oauth.register'));
    await s.exchangeOAuthCode(exchange('u1', 'lbc_used', 'w3'));

    // Two hours on: codes and access tokens are dead, so are the tokens of the revoked connection, and the
    // registration nobody connected with within an hour; the connections stay for the lists.
    const now = T0 + 2 * HOUR;
    const one = await s.purgeAuthState(now, { limit: 1 });
    expect(one.oauthCodes).toBe(1);
    expect(one.oauthTokens).toBe(1);
    expect(one.oauthClients).toBe(1);
    const rest = await s.purgeAuthState(now);
    expect(rest.oauthCodes).toBe(2); // the other dead code and the seed code
    expect(rest.oauthTokens).toBe(3); // the other access tokens and the revoked connection's refresh token
    expect(rest.oauthConnections).toBe(0);
    expect(rest.oauthClients).toBe(0);
    expect(await s.getOAuthClient('lbc_unused')).toBeUndefined();
    expect(await s.consumeOAuthCode('alive', now)).toBeDefined();

    // 31 days on: the revoked connection goes; the used registration has a live connection and stays.
    const later = await s.purgeAuthState(T0 + 31 * DAY);
    expect(later.oauthConnections).toBe(1);
    expect(later.oauthClients).toBe(0);
    expect(await s.getOAuthConnection(old.connection.id)).toBeUndefined();
    expect(await s.getOAuthConnection(keep.connection.id)).toBeDefined();
    expect(await s.getOAuthClient('lbc_used')).toBeDefined();
    expect(await s.getOAuthClient(CIMD)).toBeDefined();
  });

  test('rotated refresh tokens are kept a week for reuse detection, then purged', async (s) => {
    await seed(s);
    const x = exchange('u1', CIMD, 'w1');
    await s.exchangeOAuthCode(x);
    const pair = {
      access: { ...x.access, id: 'pa', prefix: prefixOf(700), createdAt: T0 + 1, expiresAt: T0 + 30 * DAY },
      refresh: { ...x.refresh, id: 'pr', prefix: prefixOf(701), createdAt: T0 + 1 },
    };
    expect(await s.rotateOAuthRefresh({ refreshId: x.refresh.id, ...pair, now: T0 + 1 })).toBe(true);
    await s.purgeAuthState(T0 + 6 * DAY);
    expect(await s.findOAuthToken(x.refresh.prefix)).toBeDefined();
    await s.purgeAuthState(T0 + 8 * DAY);
    expect(await s.findOAuthToken(x.refresh.prefix)).toBeUndefined();
    expect(await s.findOAuthToken(pair.refresh.prefix)).toBeDefined();
  });

  test('a registered client with no live connection and no use for 30 days is purged', async (s) => {
    await seed(s);
    await s.registerOAuthClient(client('lbc_idle'), 10, audit('oauth.register'));
    const x = exchange('u1', 'lbc_idle', 'w1');
    await s.exchangeOAuthCode(x);
    await s.revokeOAuthConnection(x.connection.id, 'user', T0 + 1, audit('oauth.connection.revoke'));
    await s.purgeAuthState(T0 + 29 * DAY);
    expect(await s.getOAuthClient('lbc_idle')).toBeDefined();
    await s.purgeAuthState(T0 + 31 * DAY);
    expect(await s.getOAuthClient('lbc_idle')).toBeUndefined();
  });

  test('registrations that never connected hold at most their share of the cap', async (s) => {
    await seed(s);
    await s.registerOAuthClient(client('lbc_a'), 3, audit('oauth.register'), { unconnectedCap: 2 });
    await s.registerOAuthClient(client('lbc_b'), 3, audit('oauth.register'), { unconnectedCap: 2 });
    await expect(
      s.registerOAuthClient(client('lbc_c'), 3, audit('oauth.register'), { unconnectedCap: 2 }),
    ).rejects.toBeInstanceOf(StorageGuardError);
    // Once one of them is used, a new registration fits again (the total cap is 3).
    await s.exchangeOAuthCode(exchange('u1', 'lbc_a', 'w1'));
    await s.registerOAuthClient(client('lbc_c'), 3, audit('oauth.register'), { unconnectedCap: 2 });
    expect(await s.countOAuthClients('dcr')).toBe(3);
  });

  test('a registered client is pending until approved, once, audited', async (s) => {
    await seed(s);
    await s.registerOAuthClient(client('lbc_p'), 10, audit('oauth.register'));
    expect(await s.countPendingOAuthClients()).toBe(1);
    expect((await s.listOAuthClientsPage({ pending: true }, T0)).items.map((r) => r.id)).toEqual(['lbc_p']);
    await s.approveOAuthClient('lbc_p', T0 + 5, audit('oauth.client.approve'));
    await s.approveOAuthClient('lbc_p', T0 + 9, audit('oauth.client.approve'));
    expect((await s.getOAuthClient('lbc_p'))?.approvedAt).toBe(T0 + 5);
    expect(await s.countPendingOAuthClients()).toBe(0);
    expect((await s.queryAudit({ name: 'oauth.client.approve' })).length).toBe(2);
    await expect(
      s.approveOAuthClient('lbc_missing', T0, audit('oauth.client.approve')),
    ).rejects.toBeInstanceOf(StorageNotFoundError);
  });

  test('an exchange without a refresh token issues the access token only; grant types are kept', async (s) => {
    await seed(s);
    await s.registerOAuthClient(
      client('lbc_noref', { grantTypes: ['authorization_code'] }),
      10,
      audit('oauth.register'),
    );
    expect((await s.getOAuthClient('lbc_noref'))?.grantTypes).toEqual(['authorization_code']);
    const x = exchange('u1', 'lbc_noref', 'w1');
    const { refresh: _unused, ...input } = x;
    expect(await s.exchangeOAuthCode(input)).toEqual({ ok: true });
    expect(await s.findOAuthToken(x.access.prefix)).toBeDefined();
    expect(await s.findOAuthToken(x.refresh.prefix)).toBeUndefined();
  });

  test('the reuse grace mints one pair for a just-rotated token, only once, only inside the window', async (s) => {
    await seed(s);
    const x = exchange('u1', CIMD, 'w1');
    await s.exchangeOAuthCode(x);
    const pair = (n: number) => ({
      access: { ...x.access, id: `ga${n}`, prefix: prefixOf(600 + n), createdAt: T0 + 2 },
      refresh: { ...x.refresh, id: `gr${n}`, prefix: prefixOf(650 + n), createdAt: T0 + 2 },
    });
    // Not rotated yet: no grace.
    expect(
      await s.graceOAuthRefresh({ refreshId: x.refresh.id, ...pair(1), now: T0 + 1, rotatedSince: T0 }),
    ).toBe(false);
    expect(await s.rotateOAuthRefresh({ refreshId: x.refresh.id, ...pair(2), now: T0 + 1 })).toBe(true);
    // Two parallel replays: exactly one gets the pair.
    const got = await Promise.all([
      s.graceOAuthRefresh({ refreshId: x.refresh.id, ...pair(3), now: T0 + 2, rotatedSince: T0 }),
      s.graceOAuthRefresh({ refreshId: x.refresh.id, ...pair(4), now: T0 + 2, rotatedSince: T0 }),
    ]);
    expect(got.filter(Boolean)).toHaveLength(1);
    const winner = got[0] ? pair(3) : pair(4);
    expect((await s.findOAuthToken(winner.refresh.prefix))?.token.id).toBe(winner.refresh.id);
    expect((await s.findOAuthToken(x.refresh.prefix))?.token.graceBy).toBe(winner.refresh.id);
    // Outside the window (rotated before `rotatedSince`): nothing.
    const y = exchange('u1', CIMD, 'w1');
    await s.exchangeOAuthCode(y);
    const ypair = (n: number) => ({
      access: { ...y.access, id: `ya${n}`, prefix: prefixOf(500 + n) },
      refresh: { ...y.refresh, id: `yr${n}`, prefix: prefixOf(550 + n) },
    });
    expect(await s.rotateOAuthRefresh({ refreshId: y.refresh.id, ...ypair(1), now: T0 + 1 })).toBe(true);
    expect(
      await s.graceOAuthRefresh({
        refreshId: y.refresh.id,
        ...ypair(2),
        now: T0 + 20_000,
        rotatedSince: T0 + 10_000,
      }),
    ).toBe(false);
  });

  test('a setting change can carry its audit row', async (s) => {
    expect(await s.getSetting('oauth.dcr')).toBeUndefined();
    await s.setSetting('oauth.dcr', 'on', audit('setting.oauth.dcr'));
    expect(await s.getSetting('oauth.dcr')).toBe('on');
    await s.setSetting('oauth.dcr', 'off', audit('setting.oauth.dcr'));
    expect(await s.getSetting('oauth.dcr')).toBe('off');
    expect((await s.queryAudit({ name: 'setting.oauth.dcr' })).length).toBe(2);
  });

  test('a tool call records its connection id', async (s) => {
    await seed(s);
    await s.recordToolCall(
      auditRow('search_products', { action: 'tool', connectionId: 'c-x', workspaceId: 'w1' }),
      {
        workspaceId: 'w1',
        day: '2027-01-15',
        calls: 1,
        upstreamRequests: 0,
      },
    );
    const [row] = await s.queryAudit({ name: 'search_products' });
    expect(row?.connectionId).toBe('c-x');
    expect(row?.tokenId).toBeNull();
  });
}
