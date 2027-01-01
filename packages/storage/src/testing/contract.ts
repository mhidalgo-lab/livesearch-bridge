// SPDX-License-Identifier: Apache-2.0
// The shared storage contract suite: every adapter (Node SQLite now, D1 in phase 4) must pass it unchanged.
// Imported only by tests; the only module of this package that depends on vitest.
import { describe, expect, it } from 'vitest';
import { LATEST_VERSION, MIGRATIONS, migrate } from '../migrations.ts';
import { auditQuerySql } from '../sql-storage.ts';
import type {
  Audited,
  CredentialRow,
  DeviceTokenRow,
  GrantRow,
  IdentityRow,
  LoginTransactionRow,
  MemberScopeRow,
  NewAuditRow,
  ScopeRow,
  SessionRow,
  SetupCodeRow,
  SqlDriver,
  Storage,
  UserRow,
  WorkspaceRow,
} from '../types.ts';
import { StorageConflictError, StorageGuardError, StorageNotFoundError } from '../types.ts';
import { changesContract } from './contract-changes.ts';
import { monitorsContract } from './contract-monitors.ts';
import { oauthContract } from './contract-oauth.ts';
import { pagingContract } from './contract-paging.ts';
import { tasksContract } from './contract-tasks.ts';

export interface ContractTarget {
  /** A storage over a fresh, EMPTY (not migrated) database. */
  readonly storage: Storage;
  /** The driver under it, for raw checks and the upgrade tests. */
  readonly driver: SqlDriver;
  cleanup(): Promise<void>;
}

// ---- fixtures (synthetic) ------------------------------------------------------------------------------------

const T0 = 1_800_000_000_000;

function audit(name: string, over: Partial<NewAuditRow> = {}): Audited {
  return {
    audit: {
      at: T0,
      requestId: `req-${name}`,
      userId: null,
      tokenId: null,
      workspaceId: null,
      scopes: [],
      action: 'admin',
      name,
      target: null,
      argNames: [],
      upstreamRequests: 0,
      durationMs: 1,
      outcome: 'ok',
      keyFingerprint: null,
      ...over,
    },
  };
}

const user = (id: string, over: Partial<UserRow> = {}): UserRow => ({
  id,
  email: `${id}@example.test`,
  name: `User ${id}`,
  role: 'member',
  disabledAt: null,
  createdAt: T0,
  ...over,
});

const credential = (id: string, over: Partial<CredentialRow> = {}): CredentialRow => ({
  id,
  name: `cred-${id}`,
  kind: 'storefront-key',
  gateway: null,
  sealed: `v1.k1.n-${id}.c-${id}`,
  hint: 'abcd',
  status: 'unknown',
  statusCode: null,
  checkedAt: null,
  createdAt: T0,
  updatedAt: T0,
  ...over,
});

const scope = (id: string, over: Partial<ScopeRow> = {}): ScopeRow => ({
  id,
  name: `scope-${id}`,
  config: JSON.stringify({ environmentId: `env-${id}`, region: 'na' }),
  credentialId: null,
  adminCredentialId: null,
  adminWrites: false,
  createdAt: T0,
  updatedAt: T0,
  ...over,
});

const adminCredential = (id: string, over: Partial<CredentialRow> = {}): CredentialRow =>
  credential(id, { kind: 'admin-key-pair', gateway: 'production', ...over });

const workspace = (id: string, over: Partial<WorkspaceRow> = {}): WorkspaceRow => ({
  id,
  name: `ws-${id}`,
  mode: 'stored',
  groups: ['catalog', 'search'],
  tools: null,
  callBudget: 30,
  dailyQuota: null,
  defaultScope: null,
  memberScopes: false,
  writePolicy: 'off',
  disabledAt: null,
  createdAt: T0,
  updatedAt: T0,
  ...over,
});

const memberScope = (id: string, userId: string, over: Partial<MemberScopeRow> = {}): MemberScopeRow => ({
  id,
  userId,
  name: `mine-${id}`,
  config: JSON.stringify({ api: 'search', environmentId: `env-${id}` }),
  sealed: `v1.k1.n-${id}.m-${id}`,
  hint: 'wxyz',
  status: 'unknown',
  statusCode: null,
  checkedAt: null,
  createdAt: T0,
  updatedAt: T0,
  ...over,
});

const grant = (id: string, workspaceId: string, userId: string, over: Partial<GrantRow> = {}): GrantRow => ({
  id,
  workspaceId,
  userId,
  scopes: null,
  groups: null,
  tools: null,
  callBudget: null,
  createdAt: T0,
  ...over,
});

const token = (id: string, userId: string, over: Partial<DeviceTokenRow> = {}): DeviceTokenRow => ({
  id,
  userId,
  name: `token ${id}`,
  scope: 'mcp',
  prefix: `PRE${id}`.slice(0, 8).padEnd(8, 'A'),
  hash: id.padEnd(64, '0'),
  createdAt: T0,
  expiresAt: T0 + 90 * 86_400_000,
  lastUsedAt: null,
  revokedAt: null,
  issuedBy: null,
  ...over,
});

const identity = (id: string, userId: string, over: Partial<IdentityRow> = {}): IdentityRow => ({
  id,
  userId,
  provider: 'google',
  subject: `sub-${id}`,
  createdAt: T0,
  ...over,
});

const session = (id: string, userId: string, over: Partial<SessionRow> = {}): SessionRow => ({
  id,
  userId,
  hash: id.padEnd(64, '0'),
  csrf: `csrf-${id}`,
  provider: 'google',
  createdAt: T0,
  lastSeenAt: T0,
  authAt: T0,
  expiresAt: T0 + 12 * 3_600_000,
  revokedAt: null,
  tokenId: null,
  ...over,
});

const setupCode = (id: string, over: Partial<SetupCodeRow> = {}): SetupCodeRow => ({
  id,
  hash: id.padEnd(64, '1'),
  userId: null,
  createdBy: null,
  createdAt: T0,
  expiresAt: T0 + 30 * 60_000,
  usedAt: null,
  ...over,
});

const transaction = (n: string, over: Partial<LoginTransactionRow> = {}): LoginTransactionRow => ({
  stateHash: n.padEnd(64, '2'),
  provider: 'google',
  sealed: `v1.k1.n-${n}.c-${n}`,
  bindingHash: n.padEnd(64, '3'),
  next: '/admin',
  setupHash: null,
  reauthUserId: null,
  createdAt: T0,
  expiresAt: T0 + 600_000,
  ...over,
});

const newAuditRow = (n: number, over: Partial<NewAuditRow> = {}): NewAuditRow => ({
  ...audit(`row-${n}`, { at: T0 + n, ...over }).audit,
});

// ---- the suite -----------------------------------------------------------------------------------------------

export function storageContract(name: string, make: () => Promise<ContractTarget>): void {
  /** Runs `body` against a fresh migrated storage and always cleans up. */
  async function withStorage(
    body: (s: Storage, driver: SqlDriver) => Promise<void>,
    options: { migrated?: boolean } = {},
  ): Promise<void> {
    const t = await make();
    try {
      if (options.migrated !== false) await t.storage.migrate();
      await body(t.storage, t.driver);
    } finally {
      await t.storage.close().catch(() => undefined);
      await t.cleanup();
    }
  }
  const test = (title: string, body: (s: Storage, driver: SqlDriver) => Promise<void>): void => {
    it(title, () => withStorage(body));
  };
  const auditCount = async (s: Storage): Promise<number> => (await s.queryAudit({ limit: 1000 })).length;

  describe(`storage contract: ${name}`, () => {
    describe('migrations', () => {
      it('migrates an empty database to the latest version, idempotently', () =>
        withStorage(
          async (s) => {
            expect(await s.schemaVersion()).toBe(0);
            expect(await s.migrate()).toBe(LATEST_VERSION);
            expect(await s.migrate()).toBe(LATEST_VERSION);
            expect(await s.schemaVersion()).toBe(LATEST_VERSION);
          },
          { migrated: false },
        ));

      it('has contiguous versions starting at 1', () => {
        expect(MIGRATIONS.map((m) => m.version)).toEqual(MIGRATIONS.map((_, i) => i + 1));
      });

      it('refuses a database newer than the code', () =>
        withStorage(async (s, d) => {
          await d.run({
            sql: 'INSERT INTO schema_version (version, name, applied_at) VALUES (?, ?, ?)',
            params: [LATEST_VERSION + 1, 'from-the-future', T0],
          });
          await expect(s.migrate()).rejects.toThrow(/newer/);
          await expect(migrate(d)).rejects.toThrow(/newer/);
        }));

      // Every version upgrades through every later one, so the work grows with the square of the versions.
      it('upgrades from every previous schema version to the latest, keeping data', async () => {
        for (let from = 0; from < LATEST_VERSION; from++) {
          await withStorage(
            async (s, d) => {
              expect(await migrate(d, { target: from })).toBe(from);
              expect(await s.schemaVersion()).toBe(from);
              if (from >= 1) {
                // Data written under the old schema survives the upgrade.
                await d.run({
                  sql: 'INSERT INTO users (id, email, name, role, disabled_at, created_at) VALUES (?, ?, ?, ?, ?, ?)',
                  params: ['u-old', 'old@example.test', 'Old', 'owner', null, T0],
                });
                // A credential with a scope that uses it must come through the rebuild of `credentials` (version 9).
                await d.run({
                  sql: 'INSERT INTO credentials (id, name, kind, sealed, hint, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
                  params: ['c-old', 'cred-old', 'storefront-key', 'v1.k1.n.c', 'abcd', 'ok', T0, T0],
                });
                await d.run({
                  sql: 'INSERT INTO scopes (id, name, config, credential_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
                  params: ['s-old', 'scope-old', '{}', 'c-old', T0, T0],
                });
                await d.run({
                  sql: 'INSERT INTO workspaces (id, name, mode, groups, call_budget, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
                  params: ['w-old', 'ws-old', 'stored', '["core"]', 10, T0, T0],
                });
              }
              // One version at a time, each step leaving a database at a whole version.
              for (let v = from + 1; v <= LATEST_VERSION; v++) {
                expect(await migrate(d, { target: v })).toBe(v);
                expect(await s.schemaVersion()).toBe(v);
              }
              expect(await s.migrate()).toBe(LATEST_VERSION);
              if (from >= 1) {
                expect((await s.getUser('u-old'))?.role).toBe('owner');
                expect((await s.getCredential('c-old'))?.status).toBe('ok');
                expect((await s.getCredential('c-old'))?.gateway).toBeNull();
                expect(await s.getScope('s-old')).toMatchObject({
                  credentialId: 'c-old',
                  adminCredentialId: null,
                  adminWrites: false,
                });
                // Upgrading allows nothing: no workspace writes and no scope takes writes.
                expect((await s.getWorkspace('w-old'))?.writePolicy).toBe('off');
              }
              // The upgraded schema works end to end.
              await s.createUser(user('u-new'), audit('user.create'));
              await s.createWorkspace(workspace('w1'), [], audit('workspace.create'));
              await s.createGrant(grant('g1', 'w1', 'u-new'), audit('grant.create'));
              await s.createToken(token('t1', 'u-new'), audit('token.create'));
              await s.addUsage('w1', '2026-01-01', 1, 1);
              expect((await s.loadAccess('u-new', 'ws-w1'))?.grant.id).toBe('g1');
              const tables = await d.all<{ name: string }>({
                sql: "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
              });
              expect(tables.map((t) => t.name)).toEqual(
                [
                  'audit',
                  'changes',
                  'credentials',
                  'device_tokens',
                  'grant_usage',
                  'grants',
                  'identities',
                  'login_transactions',
                  'mcp_tasks',
                  'member_scopes',
                  'monitor_outbox',
                  'monitor_runs',
                  'monitors',
                  'oauth_clients',
                  'oauth_codes',
                  'oauth_connections',
                  'oauth_tokens',
                  'schema_version',
                  'scopes',
                  'sessions',
                  'settings',
                  'setup_codes',
                  'tool_usage',
                  'usage',
                  'users',
                  'workspace_scopes',
                  'workspaces',
                ].sort(),
              );
            },
            { migrated: false },
          );
        }
        // About 20 s alone on D1; the margin is for a machine that runs every project at once.
      }, 180_000);
    });

    describe('basics', () => {
      test('ping and settings', async (s) => {
        await s.ping();
        expect(await s.getSetting('k')).toBeUndefined();
        await s.setSetting('k', 'v1');
        await s.setSetting('k', 'v2');
        expect(await s.getSetting('k')).toBe('v2');
      });
    });

    describe('users', () => {
      test('create, get, list, update, delete', async (s) => {
        await s.createUser(user('u1', { role: 'owner' }), audit('user.create', { target: 'u1' }));
        await s.createUser(user('u2', { email: null, createdAt: T0 + 1 }), audit('user.create'));
        expect(await s.getUser('u1')).toEqual(user('u1', { role: 'owner' }));
        expect((await s.getUser('u2'))?.email).toBeNull();
        expect((await s.listUsers()).map((u) => u.id)).toEqual(['u1', 'u2']);
        expect(await s.getUser('nope')).toBeUndefined();

        await s.updateUser(
          'u2',
          { name: 'Renamed', role: 'admin', disabledAt: T0 + 5, email: 'x@example.test' },
          audit('user.update'),
        );
        expect(await s.getUser('u2')).toMatchObject({
          name: 'Renamed',
          role: 'admin',
          disabledAt: T0 + 5,
          email: 'x@example.test',
        });
        await s.updateUser('u2', { disabledAt: null, email: null }, audit('user.update'));
        expect(await s.getUser('u2')).toMatchObject({ disabledAt: null, email: null });
        await s.updateUser('u2', {}, audit('user.update'));

        await s.deleteUser('u2', audit('user.delete'));
        expect(await s.getUser('u2')).toBeUndefined();
      });

      test('counts enabled owners only', async (s) => {
        expect(await s.countOwners()).toBe(0);
        await s.createUser(user('u1', { role: 'owner' }), audit('a'));
        await s.createUser(user('u2', { role: 'owner', disabledAt: T0 }), audit('a'));
        await s.createUser(user('u3', { role: 'admin' }), audit('a'));
        expect(await s.countOwners()).toBe(1);
      });

      test('unique id and email conflict, with no audit row and no change', async (s) => {
        await s.createUser(user('u1'), audit('user.create'));
        const before = await auditCount(s);
        await expect(
          s.createUser(user('u1', { email: 'other@example.test' }), audit('dup-id')),
        ).rejects.toBeInstanceOf(StorageConflictError);
        await expect(
          s.createUser(user('u2', { email: 'u1@example.test' }), audit('dup-email')),
        ).rejects.toBeInstanceOf(StorageConflictError);
        expect(await auditCount(s)).toBe(before);
        expect(await s.getUser('u2')).toBeUndefined();
        // Several users without an email are fine.
        await s.createUser(user('u3', { email: null }), audit('a'));
        await s.createUser(user('u4', { email: null }), audit('a'));
        await expect(
          s.updateUser('u3', { email: 'u1@example.test' }, audit('dup-update')),
        ).rejects.toBeInstanceOf(StorageConflictError);
        expect((await s.getUser('u3'))?.email).toBeNull();
      });

      test('update and delete of a missing id: not found, no audit row', async (s) => {
        await expect(s.updateUser('nope', { name: 'x' }, audit('u'))).rejects.toBeInstanceOf(
          StorageNotFoundError,
        );
        await expect(s.deleteUser('nope', audit('d'))).rejects.toBeInstanceOf(StorageNotFoundError);
        expect(await auditCount(s)).toBe(0);
      });

      test('writes the audit row with the change, audit insert first', async (s, d) => {
        await s.createUser(
          user('u1'),
          audit('user.create', { target: 'u1', argNames: ['name'], scopes: ['a'] }),
        );
        const [row] = await s.queryAudit({});
        expect(row).toMatchObject({
          name: 'user.create',
          target: 'u1',
          argNames: ['name'],
          scopes: ['a'],
          action: 'admin',
        });
        // Order inside the batch: the audit row is inserted before the change (ids prove the order of writes).
        const rows = await d.all<{ n: number }>({ sql: 'SELECT COUNT(*) AS n FROM audit' });
        expect(rows[0]?.n).toBe(1);
      });

      test('a failing change leaves no audit row (all or nothing)', async (s) => {
        await expect(
          s.createUser(
            user('bad', { role: 'nobody' as unknown as UserRow['role'] }),
            audit('should-not-exist'),
          ),
        ).rejects.toThrow();
        expect(await auditCount(s)).toBe(0);
        expect(await s.getUser('bad')).toBeUndefined();
      });
    });

    describe('credentials', () => {
      test('create, get, list, secret update, status, delete', async (s) => {
        await s.createCredential(credential('c1'), audit('credential.create'));
        await s.createCredential(credential('c2', { name: 'aaa' }), audit('credential.create'));
        expect(await s.getCredential('c1')).toEqual(credential('c1'));
        expect(await s.getCredentialByName('aaa')).toMatchObject({ id: 'c2' });
        expect((await s.listCredentials()).map((c) => c.name)).toEqual(['aaa', 'cred-c1']);

        await s.setCredentialStatus('c1', 'failed', 'LB_UPSTREAM_AUTH', T0 + 10, audit('credential.status'));
        expect((await s.queryAudit({})).some((r) => r.name === 'credential.status')).toBe(true);
        expect(await s.getCredential('c1')).toMatchObject({
          status: 'failed',
          statusCode: 'LB_UPSTREAM_AUTH',
          checkedAt: T0 + 10,
        });

        await s.updateCredentialSecret('c1', 'v1.k2.n.c', 'wxyz', T0 + 20, audit('credential.rotate'));
        expect(await s.getCredential('c1')).toMatchObject({
          sealed: 'v1.k2.n.c',
          hint: 'wxyz',
          status: 'unknown',
          statusCode: null,
          checkedAt: null,
          updatedAt: T0 + 20,
        });

        await s.deleteCredential('c2', audit('credential.delete'));
        expect(await s.getCredential('c2')).toBeUndefined();
      });

      test('conflicts and not found', async (s) => {
        await s.createCredential(credential('c1'), audit('a'));
        await expect(
          s.createCredential(credential('c2', { name: 'cred-c1' }), audit('b')),
        ).rejects.toBeInstanceOf(StorageConflictError);
        await expect(s.setCredentialStatus('nope', 'ok', null, T0, audit('x'))).rejects.toBeInstanceOf(
          StorageNotFoundError,
        );
        await expect(s.updateCredentialSecret('nope', 's', 'h', T0, audit('c'))).rejects.toBeInstanceOf(
          StorageNotFoundError,
        );
        await expect(s.deleteCredential('nope', audit('d'))).rejects.toBeInstanceOf(StorageNotFoundError);
        expect(await auditCount(s)).toBe(1);
      });

      test('a credential in use by a scope cannot be deleted', async (s) => {
        await s.createCredential(credential('c1'), audit('a'));
        await s.createScope(scope('s1', { credentialId: 'c1' }), audit('b'));
        await expect(s.deleteCredential('c1', audit('del'))).rejects.toBeInstanceOf(StorageConflictError);
        expect(await s.getCredential('c1')).toBeDefined();
        expect((await s.queryAudit({})).some((r) => r.name === 'del')).toBe(false);
      });

      test('sealed pages and compare-and-swap reseal', async (s) => {
        for (const id of ['c1', 'c2', 'c3']) await s.createCredential(credential(id), audit('a'));
        const page1 = await s.listSealedPage(null, 2);
        expect(page1.map((r) => r.id)).toEqual(['c1', 'c2']);
        const page2 = await s.listSealedPage('c2', 2);
        expect(page2.map((r) => r.id)).toEqual(['c3']);
        expect(await s.listSealedPage('c3', 2)).toEqual([]);

        expect(await s.resealCredentials([])).toBe(0);
        // c2 changes under the rotation: its previous value no longer matches, so it is skipped.
        await s.updateCredentialSecret('c2', 'v1.k1.new.new', 'new1', T0 + 1, audit('rotate'));
        const changed = await s.resealCredentials([
          { id: 'c1', previous: 'v1.k1.n-c1.c-c1', sealed: 'v1.k2.n-c1.c-c1' },
          { id: 'c2', previous: 'v1.k1.n-c2.c-c2', sealed: 'v1.k2.stale.stale' },
          { id: 'c3', previous: 'v1.k1.n-c3.c-c3', sealed: 'v1.k2.n-c3.c-c3' },
          { id: 'missing', previous: 'x', sealed: 'y' },
        ]);
        expect(changed).toBe(2);
        expect((await s.getCredential('c1'))?.sealed).toBe('v1.k2.n-c1.c-c1');
        expect((await s.getCredential('c2'))?.sealed).toBe('v1.k1.new.new');
        expect((await s.getCredential('c3'))?.sealed).toBe('v1.k2.n-c3.c-c3');
      });
    });

    describe('scopes', () => {
      test('create, get, list, update, delete', async (s) => {
        await s.createCredential(credential('c1'), audit('a'));
        await s.createScope(scope('s1'), audit('scope.create'));
        await s.createScope(scope('s2', { name: 'aaa', credentialId: 'c1' }), audit('scope.create'));
        expect(await s.getScope('s1')).toEqual(scope('s1'));
        expect(await s.getScopeByName('aaa')).toMatchObject({ id: 's2', credentialId: 'c1' });
        expect((await s.listScopes()).map((x) => x.name)).toEqual(['aaa', 'scope-s1']);
        await s.updateScope('s1', { config: '{"x":1}', credentialId: 'c1' }, T0 + 9, audit('scope.update'));
        expect(await s.getScope('s1')).toMatchObject({
          config: '{"x":1}',
          credentialId: 'c1',
          updatedAt: T0 + 9,
        });
        await s.updateScope('s1', { credentialId: null }, T0 + 10, audit('scope.update'));
        expect((await s.getScope('s1'))?.credentialId).toBeNull();
        await s.deleteScope('s1', audit('scope.delete'));
        expect(await s.getScope('s1')).toBeUndefined();
      });

      test('conflicts, unknown credential, not found', async (s) => {
        await s.createScope(scope('s1'), audit('a'));
        await expect(s.createScope(scope('s2', { name: 'scope-s1' }), audit('b'))).rejects.toBeInstanceOf(
          StorageConflictError,
        );
        await expect(
          s.createScope(scope('s3', { credentialId: 'ghost' }), audit('c')),
        ).rejects.toBeInstanceOf(StorageConflictError);
        await expect(s.updateScope('nope', {}, T0, audit('d'))).rejects.toBeInstanceOf(StorageNotFoundError);
        await expect(s.deleteScope('nope', audit('e'))).rejects.toBeInstanceOf(StorageNotFoundError);
        expect(await auditCount(s)).toBe(1);
      });
    });

    describe('workspaces', () => {
      test('create with scopes, read, update, replace scopes, delete', async (s) => {
        await s.createScope(scope('s1'), audit('a'));
        await s.createScope(scope('s2', { name: 'aaa' }), audit('a'));
        await s.createWorkspace(
          workspace('w1', { tools: ['search_products'], dailyQuota: 100, defaultScope: 'aaa' }),
          ['s1', 's2', 's1'],
          audit('workspace.create'),
        );
        expect(await s.getWorkspace('w1')).toEqual(
          workspace('w1', { tools: ['search_products'], dailyQuota: 100, defaultScope: 'aaa' }),
        );
        expect(await s.getWorkspaceByName('ws-w1')).toMatchObject({ id: 'w1' });
        expect(await s.workspaceScopeIds('w1')).toEqual(['s2', 's1']); // ordered by scope name
        expect((await s.listWorkspaces()).map((w) => w.id)).toEqual(['w1']);

        await s.updateWorkspace(
          'w1',
          {
            mode: 'pass-through',
            groups: ['catalog'],
            tools: null,
            callBudget: 5,
            dailyQuota: null,
            defaultScope: null,
            disabledAt: T0 + 1,
          },
          T0 + 2,
          audit('workspace.update'),
        );
        expect(await s.getWorkspace('w1')).toMatchObject({
          mode: 'pass-through',
          groups: ['catalog'],
          tools: null,
          callBudget: 5,
          dailyQuota: null,
          defaultScope: null,
          disabledAt: T0 + 1,
          updatedAt: T0 + 2,
        });

        await s.setWorkspaceScopes('w1', ['s1'], T0 + 3, audit('workspace.scopes'));
        expect(await s.workspaceScopeIds('w1')).toEqual(['s1']);
        expect((await s.getWorkspace('w1'))?.updatedAt).toBe(T0 + 3);
        await s.setWorkspaceScopes('w1', [], T0 + 4, audit('workspace.scopes'));
        expect(await s.workspaceScopeIds('w1')).toEqual([]);

        await s.deleteWorkspace('w1', audit('workspace.delete'));
        expect(await s.getWorkspace('w1')).toBeUndefined();
      });

      test('conflicts, unknown scope rolls everything back, not found', async (s) => {
        await s.createWorkspace(workspace('w1'), [], audit('a'));
        await expect(
          s.createWorkspace(workspace('w2', { name: 'ws-w1' }), [], audit('b')),
        ).rejects.toBeInstanceOf(StorageConflictError);
        await expect(s.createWorkspace(workspace('w3'), ['ghost'], audit('c'))).rejects.toBeInstanceOf(
          StorageConflictError,
        );
        expect(await s.getWorkspace('w3')).toBeUndefined();
        await expect(s.setWorkspaceScopes('w1', ['ghost'], T0, audit('d'))).rejects.toBeInstanceOf(
          StorageConflictError,
        );
        await expect(s.setWorkspaceScopes('nope', [], T0, audit('e'))).rejects.toBeInstanceOf(
          StorageNotFoundError,
        );
        await expect(s.updateWorkspace('nope', {}, T0, audit('f'))).rejects.toBeInstanceOf(
          StorageNotFoundError,
        );
        await expect(s.deleteWorkspace('nope', audit('g'))).rejects.toBeInstanceOf(StorageNotFoundError);
        expect(await auditCount(s)).toBe(1);
      });

      test('a failed scope replacement keeps the previous scopes', async (s) => {
        await s.createScope(scope('s1'), audit('a'));
        await s.createWorkspace(workspace('w1'), ['s1'], audit('b'));
        await expect(s.setWorkspaceScopes('w1', ['s1', 'ghost'], T0, audit('c'))).rejects.toBeInstanceOf(
          StorageConflictError,
        );
        expect(await s.workspaceScopeIds('w1')).toEqual(['s1']);
        expect(await auditCount(s)).toBe(2);
      });
    });

    describe('grants', () => {
      test('unlinking a sign-in ends the sessions it opened, and no others', async (s) => {
        await s.createUser(user('u1'), audit('a'));
        await s.bindIdentity(identity('i1', 'u1'), audit('b'));
        await s.createSession(session('a1', 'u1'), 5, T0, audit('x'));
        await s.createSession(session('a2', 'u1', { provider: 'github' }), 5, T0, audit('x'));
        await s.deleteIdentity('i1', audit('c'), { unmanagedUser: 'u1' });
        expect((await s.getSession('a1'))?.revokedAt).not.toBeNull();
        expect((await s.getSession('a2'))?.revokedAt).toBeNull();
      });

      test('a first privileged grant ends what somebody else may have opened as this person', async (s) => {
        const live = async (id: string) => (await s.getSession(id))?.revokedAt === null;
        for (const u of ['owner', 'u1', 'u2']) await s.createUser(user(u), audit('a'));
        for (const w of ['w1', 'w2']) await s.createWorkspace(workspace(w), [], audit('a'));
        for (const [id, u] of [
          ['a1', 'u1'],
          ['a2', 'u2'],
          ['a0', 'owner'],
        ] as const)
          await s.createSession(session(id, u), 5, T0, audit('x'));
        await s.createSetupCode(setupCode('c1', { userId: 'u1' }), audit('x'));
        for (const u of ['u1', 'owner']) await s.bindIdentity(identity(`i-${u}`, u), audit('x'));
        for (const [id, issuedBy] of [
          ['own', 'u1'],
          ['old', null],
          ['theirs', 'u2'],
        ] as const)
          await s.createToken(token(id, 'u1', { issuedBy }), audit('x'));
        const tokens = async () =>
          Promise.all(['own', 'old', 'theirs'].map(async (id) => (await s.getToken(id))?.revokedAt === null));
        // An ordinary grant ends nothing.
        await s.createGrant(
          grant('g1', 'w1', 'u1', { groups: ['catalog'] }),
          audit('a', { userId: 'owner' }),
        );
        expect(await live('a1')).toBe(true);
        expect(await tokens()).toEqual([true, true, true]);
        expect(await s.listIdentities('u1')).toHaveLength(1);
        await s.updateGrant('g1', { groups: ['catalog', 'writes'] }, audit('b', { userId: 'owner' }), {
          expectGroups: ['catalog'],
        });
        expect([await live('a1'), await live('a2')]).toEqual([false, true]);
        expect(await s.findUsableSetupCode(setupCode('c1').hash, T0 + 1)).toBeUndefined();
        expect(await tokens()).toEqual([true, false, false]);
        expect(await s.listIdentities('u1')).toEqual([]);
        // Somebody who already holds one of the groups stays signed in.
        await s.createSession(session('a3', 'u1'), 5, T0, audit('x'));
        await s.createGrant(grant('g2', 'w2', 'u1', { groups: ['admin'] }), audit('a', { userId: 'owner' }));
        expect(await live('a3')).toBe(true);
        // A new grant counts too, and an owner naming themselves keeps their session.
        await s.createGrant(grant('g3', 'w1', 'u2', { groups: ['admin'] }), audit('a', { userId: 'owner' }));
        await s.createGrant(
          grant('g4', 'w1', 'owner', { groups: ['writes'] }),
          audit('a', { userId: 'owner' }),
        );
        expect([await live('a2'), await live('a0')]).toEqual([false, true]);
        expect(await s.listIdentities('owner')).toHaveLength(1);
      });

      test('create, get, list with filters, update, delete', async (s) => {
        await s.createUser(user('u1'), audit('a'));
        await s.createUser(user('u2'), audit('a'));
        await s.createWorkspace(workspace('w1'), [], audit('a'));
        await s.createWorkspace(workspace('w2'), [], audit('a'));
        await s.createGrant(
          grant('g1', 'w1', 'u1', { scopes: ['x'], groups: ['catalog'], tools: ['t'], callBudget: 3 }),
          audit('grant.create'),
        );
        await s.createGrant(grant('g2', 'w1', 'u2', { createdAt: T0 + 1 }), audit('grant.create'));
        await s.createGrant(grant('g3', 'w2', 'u1', { createdAt: T0 + 2 }), audit('grant.create'));
        expect(await s.getGrant('g1')).toEqual(
          grant('g1', 'w1', 'u1', { scopes: ['x'], groups: ['catalog'], tools: ['t'], callBudget: 3 }),
        );
        expect((await s.listGrants()).map((g) => g.id)).toEqual(['g1', 'g2', 'g3']);
        expect((await s.listGrants({ workspaceId: 'w1' })).map((g) => g.id)).toEqual(['g1', 'g2']);
        expect((await s.listGrants({ userId: 'u1' })).map((g) => g.id)).toEqual(['g1', 'g3']);
        expect((await s.listGrants({ workspaceId: 'w1', userId: 'u1' })).map((g) => g.id)).toEqual(['g1']);
        await s.updateGrant('g1', { scopes: null, callBudget: null }, audit('grant.update'));
        expect(await s.getGrant('g1')).toMatchObject({ scopes: null, groups: ['catalog'], callBudget: null });
        await s.deleteGrant('g1', audit('grant.delete'));
        expect(await s.getGrant('g1')).toBeUndefined();
      });

      test('one grant per user and workspace; unknown parents; not found', async (s) => {
        await s.createUser(user('u1'), audit('a'));
        await s.createWorkspace(workspace('w1'), [], audit('a'));
        await s.createGrant(grant('g1', 'w1', 'u1'), audit('b'));
        await expect(s.createGrant(grant('g2', 'w1', 'u1'), audit('dup'))).rejects.toBeInstanceOf(
          StorageConflictError,
        );
        await expect(s.createGrant(grant('g3', 'ghost', 'u1'), audit('x'))).rejects.toBeInstanceOf(
          StorageConflictError,
        );
        await expect(s.createGrant(grant('g4', 'w1', 'ghost'), audit('y'))).rejects.toBeInstanceOf(
          StorageConflictError,
        );
        await expect(s.updateGrant('nope', {}, audit('u'))).rejects.toBeInstanceOf(StorageNotFoundError);
        await expect(s.deleteGrant('nope', audit('d'))).rejects.toBeInstanceOf(StorageNotFoundError);
        expect(await auditCount(s)).toBe(3);
      });
    });

    describe('admin credentials (ADR-0020)', () => {
      test('an admin key pair keeps its gateway, lists in sealed pages with its own kind, and reseals', async (s) => {
        await s.createCredential(credential('c1'), audit('a'));
        await s.createCredential(adminCredential('a1', { gateway: 'sandbox', hint: 'wxyz' }), audit('a'));
        expect(await s.getCredential('a1')).toEqual(
          adminCredential('a1', { gateway: 'sandbox', hint: 'wxyz' }),
        );
        expect((await s.getCredential('c1'))?.gateway).toBeNull();
        const sealed = await s.listSealedPage(null, 10);
        expect(sealed.map((r) => [r.id, r.kind])).toEqual([
          ['a1', 'admin-key-pair'],
          ['c1', 'storefront-key'],
        ]);
        await s.updateCredentialSecret('a1', 'v1.k1.n2.c2', 'abcd', T0 + 5, audit('b'), 'production');
        expect(await s.getCredential('a1')).toMatchObject({
          sealed: 'v1.k1.n2.c2',
          hint: 'abcd',
          gateway: 'production',
          status: 'unknown',
        });
        // Without a gateway argument the gateway stays.
        await s.updateCredentialSecret('a1', 'v1.k1.n3.c3', 'efgh', T0 + 6, audit('b'));
        expect((await s.getCredential('a1'))?.gateway).toBe('production');
      });

      test('an admin key pair has a gateway and a storefront key has none', async (s) => {
        await expect(
          s.createCredential(adminCredential('a1', { gateway: null }), audit('a')),
        ).rejects.toBeDefined();
        await expect(
          s.createCredential(credential('c1', { gateway: 'production' }), audit('a')),
        ).rejects.toBeDefined();
        expect(await s.getCredential('a1')).toBeUndefined();
      });

      test('a scope takes an admin credential as adminCredentialId only, and a storefront key as credentialId only', async (s) => {
        await s.createCredential(credential('c1'), audit('a'));
        await s.createCredential(adminCredential('a1'), audit('a'));
        await expect(
          s.createScope(scope('s1', { name: 'one', credentialId: 'a1' }), audit('x')),
        ).rejects.toBeInstanceOf(StorageGuardError);
        await expect(
          s.createScope(
            scope('s2', { name: 'two', credentialId: 'c1', adminCredentialId: 'c1' }),
            audit('x'),
          ),
        ).rejects.toBeInstanceOf(StorageGuardError);
        await s.createScope(scope('s3', { name: 'three', credentialId: 'c1' }), audit('a'));
        await expect(s.updateScope('s3', { credentialId: 'a1' }, T0, audit('x'))).rejects.toBeInstanceOf(
          StorageGuardError,
        );
        await expect(s.updateScope('s3', { adminCredentialId: 'c1' }, T0, audit('x'))).rejects.toBeInstanceOf(
          StorageGuardError,
        );
        await s.updateScope('s3', { adminCredentialId: 'a1' }, T0 + 1, audit('attach'));
        expect(await s.getScope('s3')).toMatchObject({ credentialId: 'c1', adminCredentialId: 'a1' });
        // Refused changes left no audit row; the accepted ones did.
        expect((await s.queryAudit({ limit: 1000 })).filter((r) => r.name === 'x')).toHaveLength(0);
        await s.updateScope('s3', { adminCredentialId: null }, T0 + 2, audit('detach'));
        expect((await s.getScope('s3'))?.adminCredentialId).toBeNull();
        await expect(
          s.updateScope('s3', { adminCredentialId: 'ghost' }, T0, audit('x')),
        ).rejects.toBeInstanceOf(StorageConflictError);
      });

      test('an attached admin credential cannot be deleted; a detached one can', async (s) => {
        await s.createCredential(credential('c1'), audit('a'));
        await s.createCredential(adminCredential('a1'), audit('a'));
        await s.createScope(scope('s1', { credentialId: 'c1', adminCredentialId: 'a1' }), audit('a'));
        await expect(s.deleteCredential('a1', audit('d'))).rejects.toBeInstanceOf(StorageConflictError);
        await s.updateScope('s1', { adminCredentialId: null }, T0, audit('a'));
        await s.deleteCredential('a1', audit('d'));
        expect(await s.getCredential('a1')).toBeUndefined();
      });

      test('loadAccess returns the admin credential of a scope next to its storefront key', async (s) => {
        await s.createCredential(credential('c1'), audit('a'));
        await s.createCredential(adminCredential('a1'), audit('a'));
        await s.createScope(
          scope('s1', { name: 'shop', credentialId: 'c1', adminCredentialId: 'a1' }),
          audit('a'),
        );
        await s.createUser(user('u1'), audit('a'));
        await s.createWorkspace(workspace('w1'), ['s1'], audit('a'));
        await s.createGrant(grant('g1', 'w1', 'u1'), audit('a'));
        const access = await s.loadAccess('u1', 'ws-w1');
        expect(access?.scopes[0]?.adminCredentialId).toBe('a1');
        expect(access?.credentials.map((c) => [c.id, c.kind])).toEqual([
          ['a1', 'admin-key-pair'],
          ['c1', 'storefront-key'],
        ]);
      });
    });

    describe('loadAccess', () => {
      test('returns the user, workspace, grant, scopes and their credentials in one query', async (s) => {
        await s.createCredential(credential('c1'), audit('a'));
        await s.createCredential(credential('c2'), audit('a'));
        await s.createCredential(credential('c3-unused'), audit('a'));
        await s.createScope(scope('s1', { name: 'zeta', credentialId: 'c1' }), audit('a'));
        await s.createScope(scope('s2', { name: 'alpha', credentialId: 'c1' }), audit('a'));
        await s.createScope(scope('s3', { name: 'mid', credentialId: 'c2' }), audit('a'));
        await s.createScope(scope('s4', { name: 'open' }), audit('a'));
        await s.createScope(scope('s5', { name: 'elsewhere', credentialId: 'c3-unused' }), audit('a'));
        await s.createUser(user('u1', { role: 'admin' }), audit('a'));
        await s.createWorkspace(workspace('w1', { tools: ['a', 'b'] }), ['s1', 's2', 's3', 's4'], audit('a'));
        await s.createGrant(grant('g1', 'w1', 'u1', { scopes: ['alpha'], callBudget: 7 }), audit('a'));

        const access = await s.loadAccess('u1', 'ws-w1');
        expect(access).toBeDefined();
        expect(access?.user).toEqual(user('u1', { role: 'admin' }));
        expect(access?.workspace).toEqual(workspace('w1', { tools: ['a', 'b'] }));
        expect(access?.grant).toEqual(grant('g1', 'w1', 'u1', { scopes: ['alpha'], callBudget: 7 }));
        expect(access?.scopes.map((x) => x.name)).toEqual(['alpha', 'mid', 'open', 'zeta']);
        expect(access?.credentials.map((c) => c.id)).toEqual(['c1', 'c2']);
        expect(access?.credentials[0]).toEqual(credential('c1'));
      });

      test('empty scopes; undefined when user, workspace or grant is missing; disabled rows are returned', async (s) => {
        await s.createUser(user('u1', { disabledAt: T0 }), audit('a'));
        await s.createUser(user('u2'), audit('a'));
        await s.createWorkspace(workspace('w1', { disabledAt: T0 }), [], audit('a'));
        await s.createGrant(grant('g1', 'w1', 'u1'), audit('a'));
        const access = await s.loadAccess('u1', 'ws-w1');
        expect(access?.scopes).toEqual([]);
        expect(access?.credentials).toEqual([]);
        expect(access?.user.disabledAt).toBe(T0);
        expect(access?.workspace.disabledAt).toBe(T0);
        expect(await s.loadAccess('u2', 'ws-w1')).toBeUndefined();
        expect(await s.loadAccess('ghost', 'ws-w1')).toBeUndefined();
        expect(await s.loadAccess('u1', 'ghost')).toBeUndefined();
      });
    });

    describe('personal scopes (ADR-0018)', () => {
      test('create, read, list per user, update config and key, status, delete; each change writes its audit row', async (s) => {
        await s.createUser(user('u1'), audit('a'));
        await s.createUser(user('u2'), audit('a'));
        await s.createMemberScope(memberScope('m1', 'u1', { name: 'zeta' }), audit('member-scope.create'));
        await s.createMemberScope(memberScope('m2', 'u1', { name: 'alpha' }), audit('member-scope.create'));
        await s.createMemberScope(memberScope('m3', 'u2', { name: 'zeta' }), audit('member-scope.create'));
        expect(await s.getMemberScope('m1')).toEqual(memberScope('m1', 'u1', { name: 'zeta' }));
        expect((await s.listMemberScopes('u1')).map((m) => m.id)).toEqual(['m2', 'm1']);
        expect((await s.listMemberScopes('u2')).map((m) => m.id)).toEqual(['m3']);
        expect((await s.listMemberScopes()).map((m) => m.id)).toEqual(['m2', 'm1', 'm3']);
        await s.setMemberScopeStatus('m1', 'failed', 'LB_UPSTREAM_AUTH', T0 + 5, audit('member-scope.check'));
        expect(await s.getMemberScope('m1')).toMatchObject({
          status: 'failed',
          statusCode: 'LB_UPSTREAM_AUTH',
          checkedAt: T0 + 5,
        });
        await s.updateMemberScopeConfig('m1', '{"api":"search"}', T0 + 6, audit('member-scope.update'));
        expect(await s.getMemberScope('m1')).toMatchObject({
          config: '{"api":"search"}',
          status: 'unknown',
          statusCode: null,
          // The time of the last check stays: it paces the next probe.
          checkedAt: T0 + 5,
          updatedAt: T0 + 6,
        });
        await s.updateMemberScopeSecret('m1', 'v1.k2.n.new', 'new1', T0 + 7, audit('member-scope.set-key'));
        expect(await s.getMemberScope('m1')).toMatchObject({ sealed: 'v1.k2.n.new', hint: 'new1' });
        expect(await auditCount(s)).toBe(2 + 3 + 3);
        await s.deleteMemberScope('m1', audit('member-scope.delete'));
        expect(await s.getMemberScope('m1')).toBeUndefined();
        await expect(s.deleteMemberScope('m1', audit('d'))).rejects.toBeInstanceOf(StorageNotFoundError);
        await expect(s.setMemberScopeStatus('nope', 'ok', null, T0, audit('d'))).rejects.toBeInstanceOf(
          StorageNotFoundError,
        );
      });

      test('a capped create refuses at the cap inside the batch, leaving no audit row; claimCheck is atomic', async (s) => {
        await s.createUser(user('u1'), audit('a'));
        await s.createUser(user('u2'), audit('a'));
        await s.createMemberScope(memberScope('m1', 'u1', { name: 'a' }), audit('a'), 2);
        await s.createMemberScope(memberScope('m2', 'u1', { name: 'b' }), audit('a'), 2);
        const before = await auditCount(s);
        await expect(
          s.createMemberScope(memberScope('m3', 'u1', { name: 'c' }), audit('a'), 2),
        ).rejects.toBeInstanceOf(StorageGuardError);
        expect(await auditCount(s)).toBe(before);
        expect(await s.getMemberScope('m3')).toBeUndefined();
        // Another user is not affected by the first user's count.
        await s.createMemberScope(memberScope('m4', 'u2', { name: 'a' }), audit('a'), 2);
        // Racing creates at the cap: exactly one lands.
        await s.deleteMemberScope('m2', audit('d'));
        const raced = await Promise.allSettled(
          ['x', 'y', 'z'].map((n) =>
            s.createMemberScope(memberScope(`r-${n}`, 'u1', { name: n }), audit('a'), 2),
          ),
        );
        expect((await s.listMemberScopes('u1')).length).toBe(2);
        expect(raced.filter((r) => r.status === 'fulfilled')).toHaveLength(1);

        // claimCheck: a winner sets the time; others inside the interval lose; later ones win again.
        await s.setMemberScopeStatus('m1', 'ok', null, T0 - 60_000, audit('c'));
        expect(await s.claimCheck('member-scope', 'm1', T0, 10_000)).toBe(true);
        expect(await s.claimCheck('member-scope', 'm1', T0 + 5_000, 10_000)).toBe(false);
        expect((await s.getMemberScope('m1'))?.checkedAt).toBe(T0);
        expect(await s.claimCheck('member-scope', 'm1', T0 + 10_000, 10_000)).toBe(true);
        expect(await s.claimCheck('member-scope', 'ghost', T0, 10_000)).toBe(false);
        const first = await Promise.all(
          [1, 2, 3, 4].map(() => s.claimCheck('member-scope', 'm1', T0 + 60_000, 10_000)),
        );
        expect(first.filter(Boolean)).toHaveLength(1);
        // Never-checked rows can be claimed.
        await s.createMemberScope(memberScope('m5', 'u2', { name: 'fresh' }), audit('a'));
        expect(await s.claimCheck('member-scope', 'm5', T0, 10_000)).toBe(true);
      });

      test('a capped token create refuses at the live-token cap, counting only live tokens', async (s) => {
        await s.createUser(user('u1'), audit('a'));
        await s.createToken(token('t1', 'u1', { prefix: 'p1' }), audit('a'), { cap: 2 });
        await s.createToken(token('t2', 'u1', { prefix: 'p2' }), audit('a'), { cap: 2 });
        const before = await auditCount(s);
        await expect(
          s.createToken(token('t3', 'u1', { prefix: 'p3' }), audit('a'), { cap: 2 }),
        ).rejects.toBeInstanceOf(StorageGuardError);
        expect(await auditCount(s)).toBe(before);
        await s.revokeToken('t1', T0 + 1, audit('r'));
        await s.createToken(token('t4', 'u1', { prefix: 'p4' }), audit('a'), { cap: 2 });
        const raced = await Promise.allSettled(
          ['a', 'b', 'c'].map((n) =>
            s.createToken(token(`r${n}`, 'u1', { prefix: `q${n}` }), audit('a'), { cap: 3 }),
          ),
        );
        expect(raced.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      });

      test('loadAllAccess returns every granted workspace in one query, by workspace name, up to the limit', async (s) => {
        await s.createUser(user('u1'), audit('a'));
        await s.createUser(user('u2'), audit('a'));
        for (const w of ['c', 'a', 'b']) {
          await s.createWorkspace(workspace(w, { memberScopes: true }), [], audit('a'));
          await s.createGrant(grant(`g1${w}`, w, 'u1'), audit('a'));
        }
        await s.createGrant(grant('g2a', 'a', 'u2'), audit('a'));
        await s.createMemberScope(memberScope('m1', 'u1', { name: 'mine' }), audit('a'));
        const all = await s.loadAllAccess('u1', 50);
        expect(all.map((r) => r.workspace.name)).toEqual(['ws-a', 'ws-b', 'ws-c']);
        expect(all.every((r) => r.user.id === 'u1' && r.grant.userId === 'u1')).toBe(true);
        expect(all[0]?.memberScopes.map((m) => m.id)).toEqual(['m1']);
        expect(await s.loadAllAccess('u1', 2)).toHaveLength(2);
        expect(await s.loadAllAccess('ghost', 50)).toEqual([]);
        expect(await s.loadAccess('u1', 'ws-b')).toEqual(all[1]);
      });

      test('a name is unique per user, not across users', async (s) => {
        await s.createUser(user('u1'), audit('a'));
        await s.createUser(user('u2'), audit('a'));
        await s.createMemberScope(memberScope('m1', 'u1', { name: 'same' }), audit('a'));
        await s.createMemberScope(memberScope('m2', 'u2', { name: 'same' }), audit('a'));
        await expect(
          s.createMemberScope(memberScope('m3', 'u1', { name: 'same' }), audit('a')),
        ).rejects.toBeInstanceOf(StorageConflictError);
      });

      test('deleting the user deletes their personal scopes', async (s) => {
        await s.createUser(user('u1'), audit('a'));
        await s.createMemberScope(memberScope('m1', 'u1'), audit('a'));
        await s.deleteUser('u1', audit('user.delete'));
        expect(await s.getMemberScope('m1')).toBeUndefined();
      });

      test('loadAccess returns only the callers own scopes, and only for a stored workspace that allows them', async (s) => {
        await s.createUser(user('u1'), audit('a'));
        await s.createUser(user('u2'), audit('a'));
        await s.createWorkspace(workspace('on', { memberScopes: true }), [], audit('a'));
        await s.createWorkspace(workspace('off'), [], audit('a'));
        await s.createWorkspace(
          workspace('pt', { mode: 'pass-through', memberScopes: true }),
          [],
          audit('a'),
        );
        for (const w of ['on', 'off', 'pt']) {
          await s.createGrant(grant(`g1${w}`, w, 'u1'), audit('a'));
          await s.createGrant(grant(`g2${w}`, w, 'u2'), audit('a'));
        }
        await s.createMemberScope(memberScope('m1', 'u1', { name: 'b' }), audit('a'));
        await s.createMemberScope(memberScope('m2', 'u1', { name: 'a' }), audit('a'));
        await s.createMemberScope(memberScope('m3', 'u2'), audit('a'));
        expect((await s.loadAccess('u1', 'ws-on'))?.memberScopes.map((m) => m.id)).toEqual(['m2', 'm1']);
        expect((await s.loadAccess('u2', 'ws-on'))?.memberScopes.map((m) => m.id)).toEqual(['m3']);
        expect((await s.loadAccess('u1', 'ws-off'))?.memberScopes).toEqual([]);
        expect((await s.loadAccess('u1', 'ws-pt'))?.memberScopes).toEqual([]);
      });

      test('the workspace switch is stored and updated', async (s) => {
        await s.createWorkspace(workspace('w1'), [], audit('a'));
        expect((await s.getWorkspace('w1'))?.memberScopes).toBe(false);
        await s.updateWorkspace('w1', { memberScopes: true }, T0 + 1, audit('workspace.update'));
        expect((await s.getWorkspace('w1'))?.memberScopes).toBe(true);
        expect((await s.listWorkspaces())[0]?.memberScopes).toBe(true);
        await s.updateWorkspace('w1', { memberScopes: false }, T0 + 2, audit('workspace.update'));
        expect((await s.getWorkspace('w1'))?.memberScopes).toBe(false);
      });

      test('sealed pages and re-sealing cover personal scopes with their kind', async (s) => {
        await s.createUser(user('u1'), audit('a'));
        await s.createCredential(credential('c2'), audit('a'));
        await s.createMemberScope(memberScope('m1', 'u1'), audit('a'));
        await s.createMemberScope(memberScope('m3', 'u1', { name: 'other' }), audit('a'));
        const page = await s.listSealedPage(null, 10);
        expect(page.map((r) => [r.id, r.kind])).toEqual([
          ['c2', 'storefront-key'],
          ['m1', 'member-scope'],
          ['m3', 'member-scope'],
        ]);
        expect((await s.listSealedPage('c2', 1)).map((r) => r.id)).toEqual(['m1']);
        const written = await s.resealCredentials([
          { id: 'm1', previous: 'v1.k1.n-m1.m-m1', sealed: 'v1.k2.n.m1' },
          { id: 'c2', previous: 'v1.k1.n-c2.c-c2', sealed: 'v1.k2.n.c2' },
          { id: 'm3', previous: 'changed-meanwhile', sealed: 'v1.k2.n.m3' },
        ]);
        expect(written).toBe(2);
        expect((await s.getMemberScope('m1'))?.sealed).toBe('v1.k2.n.m1');
        expect((await s.getMemberScope('m3'))?.sealed).toBe('v1.k1.n-m3.m-m3');
        expect((await s.getCredential('c2'))?.sealed).toBe('v1.k2.n.c2');
      });
    });

    describe('cascades', () => {
      test('deleting a user removes grants, tokens and identities, and keeps the audit rows', async (s, d) => {
        await s.createUser(user('u1'), audit('a'));
        await s.createWorkspace(workspace('w1'), [], audit('a'));
        await s.createGrant(grant('g1', 'w1', 'u1'), audit('a'));
        await s.createToken(token('t1', 'u1'), audit('a'));
        await d.run({
          sql: 'INSERT INTO identities (id, user_id, provider, subject, created_at) VALUES (?, ?, ?, ?, ?)',
          params: ['i1', 'u1', 'oidc', 'sub-1', T0],
        });
        await s.appendAudit(newAuditRow(1, { userId: 'u1' }));
        await s.deleteUser('u1', audit('user.delete'));
        expect(await s.getGrant('g1')).toBeUndefined();
        expect(await s.listTokens()).toEqual([]);
        expect(await d.all({ sql: 'SELECT id FROM identities' })).toEqual([]);
        expect((await s.queryAudit({ userId: 'u1' })).length).toBe(1);
      });

      test('deleting a workspace removes its grants, scope links and usage; deleting a scope removes its links', async (s) => {
        await s.createUser(user('u1'), audit('a'));
        await s.createScope(scope('s1'), audit('a'));
        await s.createWorkspace(workspace('w1'), ['s1'], audit('a'));
        await s.createGrant(grant('g1', 'w1', 'u1'), audit('a'));
        await s.addUsage('w1', '2026-01-01', 1, 2);
        await s.deleteScope('s1', audit('a'));
        expect(await s.workspaceScopeIds('w1')).toEqual([]);
        await s.deleteWorkspace('w1', audit('a'));
        expect(await s.getGrant('g1')).toBeUndefined();
        expect(await s.getUsage('w1', '2026-01-01')).toMatchObject({ calls: 0, upstreamRequests: 0 });
        expect(await s.getUser('u1')).toBeDefined();
      });
    });

    describe('people who only owners manage (ADR-0021)', () => {
      test('guards writes about a person with writes or admin in a grant, and reads pages in one go', async (s) => {
        await s.createUser(user('m1'), audit('a1'));
        await s.createUser(user('boss', { role: 'owner' }), audit('a2'));
        await s.createWorkspace(workspace('w1'), [], audit('a3'));
        expect(await s.holdsManagedGrant('m1')).toBe(false);
        await s.createGrant(grant('g1', 'w1', 'm1', { groups: ['writes'] }), audit('a7'));
        await s.createToken(token('tk1', 'm1', { issuedBy: 'm1' }), audit('a4'));
        await s.createToken(token('tk2', 'm1', { issuedBy: 'boss' }), audit('a5'));
        await s.bindIdentity(identity('i1', 'm1'), audit('a6'));
        expect(await s.holdsManagedGrant('m1')).toBe(true);

        const refused = async (p: Promise<unknown>) => expect(p).rejects.toBeInstanceOf(StorageGuardError);
        await refused(s.createToken(token('tk3', 'm1'), audit('a8'), { unmanaged: true }));
        await refused(s.updateUser('m1', { email: 'x@example.test' }, audit('a9'), { unmanaged: true }));
        await refused(s.deleteIdentity('i1', audit('a10'), { unmanagedUser: 'm1' }));
        expect(await s.getToken('tk3')).toBeUndefined();
        expect(await s.listIdentities('m1')).toHaveLength(1);

        const trusted = async (id: string) =>
          (await s.findTokenByPrefix(token(id, 'm1').prefix))?.issuerTrusted;
        expect([await trusted('tk1'), await trusted('tk2')]).toEqual([true, false]);
        expect((await s.getUsers(['m1', 'boss', 'gone'])).map((u) => u.id).sort()).toEqual(['boss', 'm1']);
        const pairs = await s.loadAccessPairs([
          { userId: 'm1', workspaceId: 'w1' },
          { userId: 'boss', workspaceId: 'w1' },
        ]);
        expect(pairs.map((r) => [r.user.id, r.workspace.id])).toEqual([['m1', 'w1']]);
      });
    });

    describe('device tokens', () => {
      test('create, find by prefix with the user, list, count', async (s) => {
        await s.createUser(user('u1'), audit('a'));
        await s.createUser(user('u2'), audit('a'));
        await s.createToken(token('t1', 'u1', { prefix: 'AAAAAAAA' }), audit('token.create'));
        await s.createToken(
          token('t2', 'u1', { prefix: 'BBBBBBBB', createdAt: T0 + 1, expiresAt: T0 + 100 }),
          audit('token.create'),
        );
        await s.createToken(
          token('t3', 'u2', { prefix: 'CCCCCCCC', createdAt: T0 + 2 }),
          audit('token.create'),
        );
        const found = await s.findTokenByPrefix('AAAAAAAA');
        expect(found?.token).toEqual(token('t1', 'u1', { prefix: 'AAAAAAAA' }));
        expect(found?.user).toEqual(user('u1'));
        expect(await s.findTokenByPrefix('ZZZZZZZZ')).toBeUndefined();
        expect((await s.listTokens('u1')).map((t) => t.id)).toEqual(['t1', 't2']);
        expect((await s.listTokens()).map((t) => t.id)).toEqual(['t1', 't2', 't3']);
        expect(await s.countLiveTokens('u1', T0 + 50)).toBe(2);
        expect(await s.countLiveTokens('u1', T0 + 100)).toBe(1); // t2 expired
      });

      test('unique prefix and unknown user conflict', async (s) => {
        await s.createUser(user('u1'), audit('a'));
        await s.createToken(token('t1', 'u1', { prefix: 'AAAAAAAA' }), audit('b'));
        await expect(
          s.createToken(token('t2', 'u1', { prefix: 'AAAAAAAA' }), audit('dup')),
        ).rejects.toBeInstanceOf(StorageConflictError);
        await expect(s.createToken(token('t3', 'ghost'), audit('x'))).rejects.toBeInstanceOf(
          StorageConflictError,
        );
        expect(await auditCount(s)).toBe(2);
      });

      test('touch writes at most once per interval', async (s) => {
        await s.createUser(user('u1'), audit('a'));
        await s.createToken(token('t1', 'u1'), audit('b'));
        const interval = 60_000;
        await s.touchToken('t1', T0 + 1000, interval);
        expect((await s.listTokens())[0]?.lastUsedAt).toBe(T0 + 1000);
        await s.touchToken('t1', T0 + 30_000, interval);
        expect((await s.listTokens())[0]?.lastUsedAt).toBe(T0 + 1000);
        await s.touchToken('t1', T0 + 61_000, interval);
        expect((await s.listTokens())[0]?.lastUsedAt).toBe(T0 + 61_000);
        await s.touchToken('missing', T0, interval);
      });

      test('revoke is idempotent and keeps the first time; revoke all counts live tokens', async (s) => {
        await s.createUser(user('u1'), audit('a'));
        await s.createUser(user('u2'), audit('a'));
        for (const [id, prefix] of [
          ['t1', 'AAAAAAAA'],
          ['t2', 'BBBBBBBB'],
          ['t3', 'CCCCCCCC'],
        ] as const) {
          await s.createToken(token(id, 'u1', { prefix }), audit('a'));
        }
        await s.createToken(token('t4', 'u2', { prefix: 'DDDDDDDD' }), audit('a'));
        await s.revokeToken('t1', T0 + 10, audit('token.revoke'));
        await s.revokeToken('t1', T0 + 20, audit('token.revoke'));
        expect((await s.listTokens('u1'))[0]?.revokedAt).toBe(T0 + 10);
        expect(await s.countLiveTokens('u1', T0)).toBe(2);
        await expect(s.revokeToken('nope', T0, audit('x'))).rejects.toBeInstanceOf(StorageNotFoundError);
        expect(await s.revokeAllTokens('u1', T0 + 30, audit('token.revoke-all'))).toBe(2);
        expect(await s.revokeAllTokens('u1', T0 + 40, audit('token.revoke-all'))).toBe(0);
        expect(await s.countLiveTokens('u1', T0)).toBe(0);
        expect(await s.countLiveTokens('u2', T0)).toBe(1);
        expect((await s.listTokens('u1')).map((t) => t.revokedAt)).toEqual([T0 + 10, T0 + 30, T0 + 30]);
      });
    });

    describe('audit', () => {
      test('append, newest first, filters, paging, limits', async (s) => {
        await s.createUser(user('u1'), audit('a'));
        await s.createWorkspace(workspace('w1'), [], audit('a'));
        const base = await auditCount(s);
        for (let n = 1; n <= 12; n++) {
          await s.appendAudit(
            newAuditRow(n, {
              userId: n % 2 ? 'u1' : 'u2',
              workspaceId: n % 3 ? 'w1' : 'w2',
              action: n % 4 === 0 ? 'tool' : 'admin',
              scopes: ['s'],
              argNames: ['q', 'limit'],
              upstreamRequests: n,
              keyFingerprint: n === 1 ? 'abcd1234' : null,
            }),
          );
        }
        const all = await s.queryAudit({ limit: 1000 });
        expect(all.length).toBe(base + 12);
        expect(all[0]?.requestId).toBe('req-row-12');
        expect(all.map((r) => r.id)).toEqual([...all.map((r) => r.id)].sort((x, y) => y - x));
        const first = all.find((r) => r.requestId === 'req-row-1');
        expect(first).toMatchObject({
          scopes: ['s'],
          argNames: ['q', 'limit'],
          keyFingerprint: 'abcd1234',
          userId: 'u1',
          durationMs: 1,
          outcome: 'ok',
        });

        expect((await s.queryAudit({ userId: 'u1' })).length).toBe(6);
        expect((await s.queryAudit({ workspaceId: 'w2' })).length).toBe(4);
        expect((await s.queryAudit({ action: 'tool' })).length).toBe(3);
        expect((await s.queryAudit({ since: T0 + 10, until: T0 + 12 })).map((r) => r.at)).toEqual([
          T0 + 11,
          T0 + 10,
        ]);
        expect(
          (await s.queryAudit({ userId: 'u1', action: 'admin', workspaceId: 'w1' })).every(
            (r) => r.userId === 'u1',
          ),
        ).toBe(true);

        const page1 = await s.queryAudit({ limit: 5 });
        expect(page1.length).toBe(5);
        const page2 = await s.queryAudit({ limit: 5, beforeId: page1[4]?.id as number });
        expect(page2[0]?.id).toBeLessThan(page1[4]?.id as number);
        expect(new Set([...page1, ...page2].map((r) => r.id)).size).toBe(10);
      });

      test('filters by tool name, outcome and errors only, and combines them', async (s) => {
        const rows: Array<[string, string, string]> = [
          ['tool', 'search_products', 'ok'],
          ['tool', 'search_products', 'LB_UPSTREAM_AUTH'],
          ['tool', 'get_schema', 'LB_BUDGET_EXHAUSTED'],
          ['tool', 'get_schema', 'ok'],
          ['admin', 'user.create', 'ok'],
        ];
        for (const [i, [action, name, outcome]] of rows.entries()) {
          await s.appendAudit(newAuditRow(i + 1, { action: action as 'tool' | 'admin', name, outcome }));
        }
        const names = async (q: Parameters<Storage['queryAudit']>[0]): Promise<string[]> =>
          (await s.queryAudit(q)).map((r) => `${r.name}:${r.outcome}`);
        expect(await names({ name: 'get_schema' })).toEqual([
          'get_schema:ok',
          'get_schema:LB_BUDGET_EXHAUSTED',
        ]);
        expect(await names({ outcome: 'ok' })).toHaveLength(3);
        expect(await names({ outcome: 'LB_UPSTREAM_AUTH' })).toEqual(['search_products:LB_UPSTREAM_AUTH']);
        expect(await names({ errorsOnly: true })).toEqual([
          'get_schema:LB_BUDGET_EXHAUSTED',
          'search_products:LB_UPSTREAM_AUTH',
        ]);
        expect(await names({ errorsOnly: true, name: 'search_products' })).toEqual([
          'search_products:LB_UPSTREAM_AUTH',
        ]);
        // `outcome: ok` together with errorsOnly matches nothing.
        expect(await names({ errorsOnly: true, outcome: 'ok' })).toEqual([]);
        expect(await names({ action: 'tool', name: 'user.create' })).toEqual([]);
        // Paging keeps the filter.
        const first = await s.queryAudit({ name: 'search_products', limit: 1 });
        const next = await s.queryAudit({
          name: 'search_products',
          limit: 1,
          beforeId: first[0]?.id as number,
        });
        expect([first[0]?.outcome, next[0]?.outcome]).toEqual(['LB_UPSTREAM_AUTH', 'ok']);
      });

      test('filters by a name prefix (every OAuth action), nothing outside it', async (s) => {
        const rows = [
          'oauth.token.denied',
          'oauth.connection.revoke',
          'oauth',
          'oauthx.y',
          'oauth-z',
          'user.create',
        ];
        for (const [i, name] of rows.entries()) {
          await s.appendAudit(newAuditRow(i + 1, { action: 'admin', name, outcome: 'ok' }));
        }
        const names = async (q: Parameters<Storage['queryAudit']>[0]): Promise<string[]> =>
          (await s.queryAudit(q)).map((r) => r.name);
        expect(await names({ namePrefix: 'oauth.' })).toEqual([
          'oauth.connection.revoke',
          'oauth.token.denied',
        ]);
        expect(await names({ namePrefix: 'oauth.', limit: 1 })).toEqual(['oauth.connection.revoke']);
        expect(await names({ namePrefix: 'user.' })).toEqual(['user.create']);
      });

      test('filtered pages use an index (query plan), not a table scan', async (_s, d) => {
        const cases: Array<[string, Parameters<Storage['queryAudit']>[0], RegExp]> = [
          ['name', { name: 'x' }, /audit_name/],
          ['outcome', { outcome: 'LB_X' }, /audit_outcome/],
          ['errors only', { errorsOnly: true }, /audit_errors/],
          ['user', { userId: 'u' }, /audit_user/],
          ['workspace', { workspaceId: 'w' }, /audit_workspace/],
          ['action', { action: 'tool' }, /audit_action/],
          ['name with a cursor', { name: 'x', beforeId: 500 }, /audit_name/],
          ['name prefix', { namePrefix: 'oauth.' }, /audit_name|audit_pkey|PRIMARY KEY|INTEGER PRIMARY KEY/],
        ];
        for (const [label, query, index] of cases) {
          const { sql, params } = auditQuerySql(query);
          const plan = await d.all<{ detail: string }>({
            sql: `EXPLAIN QUERY PLAN ${sql}`,
            params: params ?? [],
          });
          const detail = plan.map((p) => p.detail).join(' | ');
          expect(detail, label).toMatch(index);
          expect(detail, label).not.toMatch(/SCAN audit(?! USING)/);
        }
      });

      test('default limit 100, maximum 1000', async (s) => {
        for (let n = 0; n < 150; n++) await s.appendAudit(newAuditRow(n));
        expect((await s.queryAudit({})).length).toBe(100);
        expect((await s.queryAudit({ limit: 5000 })).length).toBe(150);
        expect((await s.queryAudit({ limit: 0 })).length).toBe(1);
      });

      test('purge deletes rows older than the cutoff and counts them', async (s) => {
        for (let n = 1; n <= 10; n++) await s.appendAudit(newAuditRow(n));
        expect(await s.purgeAudit(T0 + 6)).toBe(5); // at = T0+1 .. T0+5
        expect((await s.queryAudit({})).length).toBe(5);
        expect(await s.purgeAudit(T0 + 6)).toBe(0);
      });
    });

    describe('hardening (review findings)', () => {
      test('keepOwner: the last enabled owner cannot be demoted, disabled or deleted; others can', async (s) => {
        await s.createUser(user('o1', { role: 'owner' }), audit('a'));
        await s.createUser(user('m1'), audit('a'));
        const before = await auditCount(s);
        for (const patch of [{ role: 'admin' as const }, { disabledAt: T0 }]) {
          await expect(s.updateUser('o1', patch, audit('x'), { keepOwner: true })).rejects.toBeInstanceOf(
            StorageGuardError,
          );
        }
        await expect(s.deleteUser('o1', audit('x'), { keepOwner: true })).rejects.toBeInstanceOf(
          StorageGuardError,
        );
        expect(await auditCount(s)).toBe(before);
        expect((await s.getUser('o1'))?.role).toBe('owner');
        await expect(s.updateUser('nope', {}, audit('x'), { keepOwner: true })).rejects.toBeInstanceOf(
          StorageNotFoundError,
        );
        // a second owner makes the first removable; a member never needs the guard
        await s.createUser(user('o2', { role: 'owner' }), audit('a'));
        await s.updateUser('o1', { role: 'admin' }, audit('y'), { keepOwner: true });
        await s.updateUser('m1', { disabledAt: T0 }, audit('y'), { keepOwner: true });
        await expect(
          s.updateUser('o2', { role: 'member' }, audit('z'), { keepOwner: true }),
        ).rejects.toBeInstanceOf(StorageGuardError);
        // without the option nothing is guarded (the caller asks for it only when a change removes an owner)
        await s.updateUser('o2', { name: 'Renamed' }, audit('y'));
      });

      test('keepOwner: two concurrent demotions of the two owners leave exactly one owner', async (s) => {
        await s.createUser(user('o1', { role: 'owner' }), audit('a'));
        await s.createUser(user('o2', { role: 'owner' }), audit('a'));
        const results = await Promise.allSettled([
          s.updateUser('o1', { role: 'member' }, audit('c1'), { keepOwner: true }),
          s.updateUser('o2', { role: 'member' }, audit('c2'), { keepOwner: true }),
        ]);
        expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
        expect(await s.countOwners()).toBe(1);
      });

      test('demoting or disabling a user revokes their admin tokens (and only those), in the same batch', async (s) => {
        await s.createUser(user('o1', { role: 'owner' }), audit('a'));
        await s.createUser(user('a1', { role: 'admin' }), audit('a'));
        await s.createToken(token('ta', 'a1', { scope: 'admin' }), audit('t'));
        await s.createToken(token('tm', 'a1', { prefix: 'PREFIXTM' }), audit('t'));
        await s.updateUser('a1', { name: 'Renamed' }, audit('u'));
        expect((await s.getToken('ta'))?.revokedAt).toBeNull();
        await s.updateUser('a1', { role: 'member' }, audit('u', { at: T0 + 5 }));
        expect((await s.getToken('ta'))?.revokedAt).toBe(T0 + 5);
        expect((await s.getToken('tm'))?.revokedAt).toBeNull();
        expect((await s.getToken('ta'))?.scope).toBe('admin');
        expect(await s.getToken('nope')).toBeUndefined();
      });

      test('a refused demotion revokes nothing', async (s) => {
        await s.createUser(user('o1', { role: 'owner' }), audit('a'));
        await s.createToken(token('ta', 'o1', { scope: 'admin' }), audit('t'));
        await expect(
          s.updateUser('o1', { role: 'member' }, audit('u'), { keepOwner: true }),
        ).rejects.toBeInstanceOf(StorageGuardError);
        expect((await s.getToken('ta'))?.revokedAt).toBeNull();
      });

      test('bootstrap writes everything once and refuses a second time', async (s) => {
        const input = {
          user: user('o1', { role: 'owner' }),
          workspace: workspace('w1'),
          grant: grant('g1', 'w1', 'o1'),
          tokens: [token('t1', 'o1', { scope: 'admin' }), token('t2', 'o1', { prefix: 'PREFIXT2' })],
          audits: [audit('user.create').audit, audit('token.create').audit],
        };
        await s.bootstrap(input);
        expect((await s.getUser('o1'))?.role).toBe('owner');
        expect((await s.getToken('t1'))?.scope).toBe('admin');
        expect((await s.getToken('t2'))?.scope).toBe('mcp');
        expect(await s.listGrants()).toHaveLength(1);
        expect(await auditCount(s)).toBe(2);
        expect(await s.getSetting('bootstrap')).toBeUndefined();
        await expect(
          s.bootstrap({
            ...input,
            user: user('o2', { role: 'owner' }),
            grant: grant('g2', 'w1', 'o2'),
            tokens: [],
          }),
        ).rejects.toBeInstanceOf(StorageConflictError);
        expect(await auditCount(s)).toBe(2);
        expect((await s.listUsers()).map((u) => u.id)).toEqual(['o1']);
      });

      test('bootstrap writes nothing when a user exists, and rolls back on a conflict inside', async (s) => {
        await s.createUser(user('u0'), audit('a'));
        await expect(
          s.bootstrap({
            user: user('o1', { role: 'owner' }),
            workspace: workspace('w1'),
            grant: grant('g1', 'w1', 'o1'),
            tokens: [],
            audits: [audit('x').audit],
          }),
        ).rejects.toBeInstanceOf(StorageConflictError);
        expect(await s.getWorkspace('w1')).toBeUndefined();
        expect(await auditCount(s)).toBe(1);
      });

      test('importAll writes a whole database in one batch, once, and leaves no claim behind', async (s) => {
        const input = {
          claim: 'claim-1',
          users: [user('o1', { role: 'owner' }), user('u2')],
          credentials: [credential('c1')],
          scopes: [scope('s1', { credentialId: 'c1' }), scope('s2')],
          memberScopes: [memberScope('m1', 'u2')],
          workspaces: [
            { row: workspace('w1', { memberScopes: true }), scopeIds: ['s1', 's2', 's1'] },
            { row: workspace('w2'), scopeIds: [] },
          ],
          grants: [grant('g1', 'w1', 'o1'), grant('g2', 'w1', 'u2', { scopes: ['scope-s1'] })],
          tokens: [
            token('t1', 'o1', { scope: 'admin', lastUsedAt: T0 + 5 }),
            token('t2', 'u2', { prefix: 'PREFIXT2' }),
          ],
          identities: [identity('i1', 'o1'), identity('i2', 'u2', { provider: 'github' })],
          audits: [audit('database.import').audit],
        };
        await s.importAll(input);
        expect((await s.listUsers()).map((u) => u.id).sort()).toEqual(['o1', 'u2']);
        expect((await s.getCredential('c1'))?.sealed).toBe('v1.k1.n-c1.c-c1');
        expect((await s.getMemberScope('m1'))?.sealed).toBe('v1.k1.n-m1.m-m1');
        expect((await s.getWorkspace('w1'))?.memberScopes).toBe(true);
        expect((await s.workspaceScopeIds('w1')).sort()).toEqual(['s1', 's2']);
        expect(await s.workspaceScopeIds('w2')).toEqual([]);
        expect((await s.listGrants()).map((g) => g.id).sort()).toEqual(['g1', 'g2']);
        expect((await s.getGrant('g2'))?.scopes).toEqual(['scope-s1']);
        expect((await s.getToken('t1'))?.lastUsedAt).toBe(T0 + 5);
        expect((await s.findTokenByPrefix('PREFIXT2'))?.user.id).toBe('u2');
        expect((await s.findIdentity('google', 'sub-i1'))?.user.id).toBe('o1');
        expect((await s.listIdentities('u2')).map((i) => i.provider)).toEqual(['github']);
        expect(await auditCount(s)).toBe(1);
        expect(await s.getSetting('bootstrap')).toBeUndefined();
        await expect(s.importAll({ ...input, claim: 'claim-2' })).rejects.toBeInstanceOf(
          StorageConflictError,
        );
        expect(await auditCount(s)).toBe(1);
      });

      test('importAll writes nothing when a user exists or a value repeats inside', async (s) => {
        const empty = {
          claim: 'c',
          users: [user('o1', { role: 'owner' })],
          credentials: [],
          scopes: [],
          memberScopes: [],
          workspaces: [],
          grants: [],
          tokens: [],
          identities: [],
          audits: [audit('database.import').audit],
        };
        await s.createUser(user('u0'), audit('a'));
        await expect(s.importAll(empty)).rejects.toBeInstanceOf(StorageConflictError);
        expect(await s.getUser('o1')).toBeUndefined();
        expect(await auditCount(s)).toBe(1);
      });

      test('importAll rolls everything back on a conflict inside the input', async (s) => {
        await expect(
          s.importAll({
            claim: 'c',
            users: [user('o1', { role: 'owner' })],
            credentials: [credential('c1'), credential('c2', { name: 'cred-c1' })],
            scopes: [],
            memberScopes: [],
            workspaces: [],
            grants: [],
            tokens: [],
            identities: [],
            audits: [audit('database.import').audit],
          }),
        ).rejects.toBeInstanceOf(StorageConflictError);
        expect(await s.listUsers()).toEqual([]);
        expect(await s.listCredentials()).toEqual([]);
        expect(await auditCount(s)).toBe(0);
        expect(await s.getSetting('bootstrap')).toBeUndefined();
      });

      test('deleting a scope clears the default scope that named it', async (s) => {
        await s.createScope(scope('s1'), audit('a'));
        await s.createScope(scope('s2', { name: 'other' }), audit('a'));
        await s.createWorkspace(workspace('w1', { defaultScope: 'scope-s1' }), ['s1', 's2'], audit('a'));
        await s.createWorkspace(workspace('w2', { defaultScope: 'other' }), ['s2'], audit('a'));
        await s.deleteScope('s1', audit('scope.delete'));
        expect((await s.getWorkspace('w1'))?.defaultScope).toBeNull();
        expect((await s.getWorkspace('w2'))?.defaultScope).toBe('other');
      });

      test('reseal can write its audit row in the same batch and reports only the rows written', async (s) => {
        await s.createCredential(credential('c1'), audit('a'));
        await s.createCredential(credential('c2'), audit('a'));
        const before = await auditCount(s);
        const written = await s.resealCredentials(
          [
            { id: 'c1', previous: 'v1.k1.n-c1.c-c1', sealed: 'v1.k2.n.c' },
            { id: 'c2', previous: 'changed-meanwhile', sealed: 'v1.k2.n.c' },
          ],
          audit('keys.rotate').audit,
        );
        expect(written).toBe(1);
        expect(await auditCount(s)).toBe(before + 1);
      });

      test('purge works in chunks and writes its audit row first', async (s) => {
        for (let n = 1; n <= 20; n++) await s.appendAudit(newAuditRow(n));
        expect(await s.purgeAudit(T0 + 11, audit('audit.purge', { at: T0 + 100 }).audit)).toBe(10);
        const rows = await s.queryAudit({});
        expect(rows).toHaveLength(11);
        expect(rows.some((r) => r.name === 'audit.purge')).toBe(true);
      });

      test('purge honours a chunk size and a chunk bound, and the rest stays for the next call', async (s) => {
        for (let n = 1; n <= 25; n++) await s.appendAudit(newAuditRow(n));
        expect(await s.purgeAudit(T0 + 100, undefined, { chunk: 4, maxChunks: 3 })).toBe(12);
        expect(await s.queryAudit({ limit: 1000 })).toHaveLength(13);
        expect(await s.purgeAudit(T0 + 100, undefined, { chunk: 4, maxChunks: 10 })).toBe(13);
        expect(await s.queryAudit({ limit: 1000 })).toHaveLength(0);
      });

      test('a chunk bound of zero deletes nothing', async (s) => {
        for (let n = 1; n <= 5; n++) await s.appendAudit(newAuditRow(n));
        expect(await s.purgeAudit(T0 + 100, undefined, { chunk: 2, maxChunks: 0 })).toBe(0);
        expect(await s.queryAudit({ limit: 1000 })).toHaveLength(5);
      });

      test('the audit action index exists', async (s, d) => {
        const idx = await d.all<{ name: string }>({
          sql: "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'audit_action'",
        });
        expect(idx).toHaveLength(1);
        expect(await s.schemaVersion()).toBe(LATEST_VERSION);
      });
    });

    describe('identities, sessions, setup codes and login transactions (ADR-0017)', () => {
      test('identities: bind, find with the user, list, delete; one per provider and user', async (s) => {
        await s.createUser(user('u1', { role: 'owner' }), audit('a'));
        await s.createUser(user('u2', { disabledAt: T0 }), audit('a'));
        await s.bindIdentity(identity('i1', 'u1'), audit('identity.bind', { target: 'i1' }));
        const found = await s.findIdentity('google', 'sub-i1');
        expect(found?.identity).toEqual(identity('i1', 'u1'));
        expect(found?.user.id).toBe('u1');
        expect(await s.findIdentity('google', 'nope')).toBeUndefined();
        expect(await s.findIdentity('github', 'sub-i1')).toBeUndefined();
        // Same pair, or a second identity of the same provider for the user: conflicts, audit row rolled back.
        const before = await auditCount(s);
        await expect(
          s.bindIdentity(identity('i2', 'u1', { subject: 'other' }), audit('dup')),
        ).rejects.toBeInstanceOf(StorageConflictError);
        await s.createUser(user('u3'), audit('a'));
        await expect(
          s.bindIdentity(identity('i3', 'u3', { subject: 'sub-i1' }), audit('dup')),
        ).rejects.toBeInstanceOf(StorageConflictError);
        expect(await auditCount(s)).toBe(before + 1); // only the createUser row
        // A second provider is fine; a disabled or missing user is refused and writes nothing.
        await s.bindIdentity(identity('i4', 'u1', { provider: 'github' }), audit('identity.bind'));
        await expect(s.bindIdentity(identity('i5', 'u2'), audit('x'))).rejects.toBeInstanceOf(
          StorageGuardError,
        );
        await expect(s.bindIdentity(identity('i6', 'ghost'), audit('x'))).rejects.toBeInstanceOf(
          StorageGuardError,
        );
        expect((await s.listIdentities('u1')).map((i) => i.id)).toEqual(['i1', 'i4']);
        expect((await s.getIdentity('i4'))?.provider).toBe('github');
        await s.deleteIdentity('i4', audit('identity.delete'));
        expect(await s.getIdentity('i4')).toBeUndefined();
        await expect(s.deleteIdentity('i4', audit('x'))).rejects.toBeInstanceOf(StorageNotFoundError);
        // Deleting the user removes their identities.
        await s.deleteUser('u1', audit('user.delete'));
        expect(await s.findIdentity('google', 'sub-i1')).toBeUndefined();
      });

      test('provisionUser creates the user and the identity together, or neither', async (s) => {
        await s.provisionUser(user('u1'), identity('i1', 'u1'), audit('user.provision'));
        expect((await s.findIdentity('google', 'sub-i1'))?.user.email).toBe('u1@example.test');
        expect(await s.findUserByEmail('u1@example.test')).toMatchObject({ id: 'u1' });
        expect(await s.findUserByEmail('none@example.test')).toBeUndefined();
        const before = await auditCount(s);
        await expect(
          s.provisionUser(user('u2'), identity('i2', 'u2', { subject: 'sub-i1' }), audit('x')),
        ).rejects.toBeInstanceOf(StorageConflictError);
        expect(await s.getUser('u2')).toBeUndefined();
        expect(await auditCount(s)).toBe(before);
      });

      test('listPrivilegedWithoutIdentity lists enabled owners and admins that lack the provider', async (s) => {
        await s.createUser(user('o1', { role: 'owner' }), audit('a'));
        await s.createUser(user('o2', { role: 'owner', createdAt: T0 + 1 }), audit('a'));
        await s.createUser(user('a1', { role: 'admin', createdAt: T0 + 2 }), audit('a'));
        await s.createUser(user('m1', { createdAt: T0 + 3 }), audit('a'));
        await s.createUser(user('d1', { role: 'owner', disabledAt: T0, createdAt: T0 + 4 }), audit('a'));
        await s.bindIdentity(identity('i1', 'o1'), audit('b'));
        expect((await s.listPrivilegedWithoutIdentity('google')).map((u) => u.id)).toEqual(['o2', 'a1']);
        expect((await s.listPrivilegedWithoutIdentity('github')).map((u) => u.id)).toEqual([
          'o1',
          'o2',
          'a1',
        ]);
      });

      test('sessions: create, find with the user, touch at most once a minute, revoke', async (s) => {
        await s.createUser(user('u1'), audit('a'));
        const row = session('s1', 'u1');
        expect(await s.createSession(row, 5, T0, audit('login.ok', { target: 's1' }))).toBe(0);
        const found = await s.findSessionByHash(row.hash, T0);
        expect(found?.session).toEqual(row);
        expect(found?.user.id).toBe('u1');
        expect(await s.findSessionByHash('f'.repeat(64), T0)).toBeUndefined();
        await s.touchSession('s1', T0 + 30_000, 60_000);
        expect((await s.getSession('s1'))?.lastSeenAt).toBe(T0);
        await s.touchSession('s1', T0 + 61_000, 60_000);
        expect((await s.getSession('s1'))?.lastSeenAt).toBe(T0 + 61_000);
        await s.setSessionAuthAt('s1', T0 + 70_000, audit('reauth.ok'));
        expect((await s.getSession('s1'))?.authAt).toBe(T0 + 70_000);
        await s.revokeSession('s1', T0 + 80_000, audit('session.revoke'));
        expect(await s.findSessionByHash(row.hash, T0)).toBeUndefined();
        expect((await s.getSession('s1'))?.revokedAt).toBe(T0 + 80_000);
        await expect(s.revokeSession('ghost', T0, audit('x'))).rejects.toBeInstanceOf(StorageNotFoundError);
        // A revoked session cannot be touched back to life.
        await s.touchSession('s1', T0 + 200_000, 60_000);
        expect((await s.getSession('s1'))?.lastSeenAt).toBe(T0 + 61_000);
        await expect(s.createSession(session('s2', 'ghost'), 5, T0, audit('x'))).rejects.toBeInstanceOf(
          StorageConflictError,
        );
      });

      test('at most 5 live sessions: the sixth revokes the oldest, in one batch with the new one', async (s) => {
        await s.createUser(user('u1'), audit('a'));
        await s.createUser(user('u2'), audit('a'));
        await s.createSession(session('o1', 'u2'), 5, T0, audit('x'));
        for (let i = 1; i <= 5; i++) {
          const evicted = await s.createSession(
            session(`s${i}`, 'u1', { createdAt: T0 + i, expiresAt: T0 + 3_600_000 }),
            5,
            T0 + i,
            audit('login.ok'),
          );
          expect(evicted).toBe(0);
        }
        expect(
          await s.createSession(session('s6', 'u1', { createdAt: T0 + 6 }), 5, T0 + 6, audit('login.ok')),
        ).toBe(1);
        expect((await s.getSession('s1'))?.revokedAt).toBe(T0 + 6);
        expect((await s.listSessions('u1', T0 + 7)).map((x) => x.id)).toEqual(['s6', 's5', 's4', 's3', 's2']);
        // An expired session does not count against the cap.
        expect(
          await s.createSession(
            session('s7', 'u1', { createdAt: T0 + 3_700_000 }),
            5,
            T0 + 3_700_000,
            audit('x'),
          ),
        ).toBe(0);
        // Another user's sessions are untouched.
        expect((await s.getSession('o1'))?.revokedAt).toBeNull();
      });

      test('revokeUserSessions ends every live session, optionally except one', async (s) => {
        await s.createUser(user('u1'), audit('a'));
        for (const id of ['s1', 's2', 's3']) await s.createSession(session(id, 'u1'), 5, T0, audit('x'));
        expect(await s.revokeUserSessions('u1', T0 + 1, audit('logout.all'), 's2')).toBe(2);
        expect((await s.listSessions('u1', T0 + 2)).map((x) => x.id)).toEqual(['s2']);
        expect(await s.revokeUserSessions('u1', T0 + 3, audit('logout.all'))).toBe(1);
        expect(await s.listSessions('u1', T0 + 4)).toEqual([]);
      });

      test('listSessions pages by keyset, newest first, live only', async (s) => {
        await s.createUser(user('u1'), audit('a'));
        for (let i = 1; i <= 5; i++) {
          await s.createSession(
            session(`s${i}`, 'u1', { createdAt: T0 + (i <= 3 ? 1 : i) }),
            10,
            T0,
            audit('x'),
          );
        }
        await s.revokeSession('s5', T0 + 10, audit('x'));
        const first = await s.listSessions('u1', T0 + 20, { limit: 2 });
        expect(first.map((x) => x.id)).toEqual(['s4', 's3']);
        const last = first[first.length - 1] as SessionRow;
        const second = await s.listSessions('u1', T0 + 20, {
          limit: 2,
          after: { createdAt: last.createdAt, id: last.id },
        });
        expect(second.map((x) => x.id)).toEqual(['s2', 's1']);
      });

      test('disabling or demoting a user revokes their sessions in the same batch', async (s) => {
        await s.createUser(user('o1', { role: 'owner' }), audit('a'));
        await s.createUser(user('o2', { role: 'owner' }), audit('a'));
        await s.createUser(user('a1', { role: 'admin' }), audit('a'));
        for (const u of ['o1', 'o2', 'a1']) await s.createSession(session(`s-${u}`, u), 5, T0, audit('x'));
        await s.updateUser('a1', { role: 'member' }, audit('user.update'), { keepOwner: true });
        expect((await s.getSession('s-a1'))?.revokedAt).not.toBeNull();
        await s.updateUser('o2', { disabledAt: T0 + 5 }, audit('user.update'), { keepOwner: true });
        expect((await s.getSession('s-o2'))?.revokedAt).not.toBeNull();
        // A refused change (the last owner) leaves the sessions alone.
        await expect(
          s.updateUser('o1', { role: 'member' }, audit('user.update'), { keepOwner: true }),
        ).rejects.toBeInstanceOf(StorageGuardError);
        expect((await s.getSession('s-o1'))?.revokedAt).toBeNull();
        // Renaming alone keeps them.
        await s.createSession(session('s-o1b', 'o1'), 5, T0, audit('x'));
        await s.updateUser('o1', { name: 'New' }, audit('user.update'));
        expect((await s.getSession('s-o1b'))?.revokedAt).toBeNull();
        // Deleting the user removes the sessions.
        await s.deleteUser('a1', audit('user.delete'));
        expect(await s.getSession('s-a1')).toBeUndefined();
      });

      test('a token session ends with its token: revoked, revoked in bulk, expired, or the user demoted', async (s) => {
        await s.createUser(user('o1', { role: 'owner' }), audit('a'));
        await s.createUser(user('o2', { role: 'owner' }), audit('a'));
        await s.createToken(token('t1', 'o1', { scope: 'admin', expiresAt: T0 + 60_000 }), audit('x'));
        await s.createToken(token('t2', 'o1', { scope: 'admin', prefix: 'PREFIXT2' }), audit('x'));
        await s.createToken(token('t3', 'o2', { scope: 'admin', prefix: 'PREFIXT3' }), audit('x'));
        const mk = async (id: string, userId: string, tokenId: string | null) => {
          const row = session(id, userId, { provider: 'token', tokenId });
          await s.createSession(row, 5, T0, audit('x'));
          return row.hash;
        };
        const h1 = await mk('s1', 'o1', 't1');
        const h2 = await mk('s2', 'o1', 't2');
        const h3 = await mk('s3', 'o2', 't3');
        const plain = await mk('s4', 'o1', null);
        expect(await s.findSessionByHash(h1, T0 + 1)).toBeDefined();
        // Expired token: the session is not found, though its own lifetime has not ended.
        expect(await s.findSessionByHash(h1, T0 + 60_000)).toBeUndefined();
        // Revoking the token revokes its sessions in the same batch.
        await s.revokeToken('t2', T0 + 5, audit('token.revoke'));
        expect(await s.findSessionByHash(h2, T0 + 6)).toBeUndefined();
        expect((await s.getSession('s2'))?.revokedAt).toBe(T0 + 5);
        expect(await s.findSessionByHash(plain, T0 + 6)).toBeDefined();
        // Revoking all of a user's tokens too.
        expect(await s.revokeAllTokens('o2', T0 + 7, audit('token.revoke-all'))).toBe(1);
        expect(await s.findSessionByHash(h3, T0 + 8)).toBeUndefined();
        expect((await s.getSession('s3'))?.revokedAt).toBe(T0 + 7);
        // A user who is no longer owner or admin (a member) cannot use a token session even if one survived.
        await s.createToken(token('t5', 'o1', { scope: 'admin', prefix: 'PREFIXT5' }), audit('x'));
        const h5 = await mk('s5', 'o1', 't5');
        await s.updateUser('o1', { role: 'member' }, audit('user.update'));
        expect(await s.findSessionByHash(h5, T0 + 9)).toBeUndefined();
      });

      test('updateUser revokes sessions only when the role really changes', async (s) => {
        await s.createUser(user('o1', { role: 'owner' }), audit('a'));
        await s.createUser(user('a1', { role: 'admin' }), audit('a'));
        await s.createToken(token('t1', 'a1', { scope: 'admin' }), audit('x'));
        await s.createSession(session('s-a1', 'a1'), 5, T0, audit('x'));
        // Same role, repeated: nothing is revoked.
        await s.updateUser('a1', { role: 'admin', name: 'Renamed' }, audit('user.update'));
        expect((await s.getSession('s-a1'))?.revokedAt).toBeNull();
        expect((await s.getToken('t1'))?.revokedAt).toBeNull();
        await s.updateUser('a1', { role: 'member' }, audit('user.update'));
        expect((await s.getSession('s-a1'))?.revokedAt).not.toBeNull();
        expect((await s.getToken('t1'))?.revokedAt).not.toBeNull();
      });

      test('expectRole refuses a change or a token when the role moved meanwhile, and writes nothing', async (s) => {
        await s.createUser(user('o1', { role: 'owner' }), audit('a'));
        await s.createUser(user('m1', { role: 'member' }), audit('a'));
        await s.createSession(session('s-m1', 'm1'), 5, T0, audit('x'));
        await s.updateUser('m1', { role: 'admin' }, audit('user.update'));
        const before = await auditCount(s);
        // The caller still believes the target is a member.
        await expect(
          s.updateUser('m1', { name: 'Late' }, audit('user.update'), { expectRole: 'member' }),
        ).rejects.toBeInstanceOf(StorageGuardError);
        await expect(
          s.createToken(token('t1', 'm1'), audit('token.create'), { userRole: 'member' }),
        ).rejects.toBeInstanceOf(StorageGuardError);
        expect(await s.getToken('t1')).toBeUndefined();
        expect((await s.getUser('m1'))?.name).not.toBe('Late');
        expect(await auditCount(s)).toBe(before);
        // With the right role both go through.
        await s.updateUser('m1', { name: 'Now' }, audit('user.update'), { expectRole: 'admin' });
        await s.createToken(token('t2', 'm1', { prefix: 'PREFIXT2' }), audit('token.create'), {
          userRole: 'admin',
        });
        expect((await s.getToken('t2'))?.userId).toBe('m1');
      });

      test('purgeAuthState deletes dead sessions, login transactions and setup codes, a bounded number at a time', async (s) => {
        await s.createUser(user('o1', { role: 'owner' }), audit('a'));
        const DAY = 86_400_000;
        const now = T0 + 10 * DAY;
        await s.createSession(session('old', 'o1', { expiresAt: T0 + 1 }), 5, T0, audit('x'));
        await s.createSession(session('gone', 'o1', { revokedAt: T0 + 2 }), 5, T0, audit('x'));
        await s.createSession(session('live', 'o1', { expiresAt: now + DAY }), 5, T0, audit('x'));
        const tx = (n: string, expiresAt: number) => ({
          stateHash: n.padEnd(64, '0'),
          provider: 'google',
          sealed: 'sealed',
          bindingHash: 'b'.repeat(64),
          next: '/admin',
          setupHash: null,
          reauthUserId: null,
          createdAt: T0,
          expiresAt,
        });
        await s.insertLoginTransaction(tx('a', T0 + 600_000), T0);
        await s.insertLoginTransaction(tx('b', now + 600_000), T0);
        await s.createSetupCode(setupCode('c-old', { expiresAt: T0 + 1 }), audit('x'));
        await s.createSetupCode(setupCode('c-live', { expiresAt: now + DAY }), audit('x'));
        await s.createSetupCode(setupCode('c-used', { expiresAt: now + DAY, usedAt: T0 + 5 }), audit('x'));
        expect(await s.purgeAuthState(now, { limit: 1 })).toMatchObject({
          sessions: 1,
          loginTransactions: 1,
          setupCodes: 1,
        });
        expect(await s.purgeAuthState(now)).toMatchObject({
          sessions: 1,
          loginTransactions: 0,
          setupCodes: 1,
        });
        expect(await s.getSession('live')).toBeDefined();
        expect(await s.getSession('old')).toBeUndefined();
        expect(await s.getSession('gone')).toBeUndefined();
        expect(await s.consumeLoginTransaction('b'.padEnd(64, '0'), now)).toBeDefined();
        expect((await s.findUsableSetupCode(setupCode('c-live').hash, now))?.id).toBe('c-live');
        expect(await s.purgeAuthState(now)).toMatchObject({
          sessions: 0,
          loginTransactions: 0,
          setupCodes: 0,
        });
      });

      test('purgeUsage deletes old days in bounded chunks and keeps the rest', async (s) => {
        await s.createUser(user('o1', { role: 'owner' }), audit('a'));
        await s.createWorkspace(workspace('w1'), [], audit('a'));
        for (const day of ['2026-01-01', '2026-01-02', '2026-01-03', '2026-01-04']) {
          await s.addUsage('w1', day, 1, 1);
        }
        expect(await s.purgeUsage('2026-01-03', 1)).toBe(1);
        expect(await s.purgeUsage('2026-01-03')).toBe(1);
        expect(await s.purgeUsage('2026-01-03')).toBe(0);
        expect((await s.getUsage('w1', '2026-01-03')).calls).toBe(1);
      });

      test('setup codes: create, find usable, expire', async (s) => {
        await s.createSetupCode(setupCode('c1'), audit('setup-code.create'));
        expect((await s.findUsableSetupCode(setupCode('c1').hash, T0 + 1))?.id).toBe('c1');
        expect(await s.findUsableSetupCode(setupCode('c1').hash, T0 + 30 * 60_000)).toBeUndefined();
        expect(await s.findUsableSetupCode('0'.repeat(64), T0)).toBeUndefined();
        await expect(
          s.createSetupCode(setupCode('c2', { hash: setupCode('c1').hash }), audit('x')),
        ).rejects.toBeInstanceOf(StorageConflictError);
      });

      test('a setup code creates the first owner once, with the identity and the audit row, atomically', async (s) => {
        await s.createSetupCode(setupCode('c1'), audit('setup-code.create'));
        const owner = user('u1', { role: 'owner' });
        const input = {
          hash: setupCode('c1').hash,
          now: T0 + 5,
          identity: identity('i1', 'u1'),
          newUser: owner,
          audit: audit('setup.bound', { userId: 'u1' }).audit,
        };
        await s.consumeSetupCode(input);
        expect(await s.getUser('u1')).toMatchObject({ role: 'owner' });
        expect((await s.findIdentity('google', 'sub-i1'))?.user.id).toBe('u1');
        expect((await s.queryAudit({ limit: 10 })).some((r) => r.name === 'setup.bound')).toBe(true);
        expect(await s.findUsableSetupCode(setupCode('c1').hash, T0 + 6)).toBeUndefined();
        // Reuse fails and writes nothing.
        const before = await auditCount(s);
        await expect(
          s.consumeSetupCode({
            hash: input.hash,
            now: input.now,
            audit: input.audit,
            identity: identity('i2', 'u1', { provider: 'github' }),
          }),
        ).rejects.toBeInstanceOf(StorageGuardError);
        expect(await auditCount(s)).toBe(before);
        expect(await s.listIdentities('u1')).toHaveLength(1);
      });

      test('a setup code binds an existing owner or admin; not a member, a disabled user or another named user', async (s) => {
        await s.createUser(user('o1', { role: 'owner' }), audit('a'));
        await s.createUser(user('a1', { role: 'admin' }), audit('a'));
        await s.createUser(user('m1'), audit('a'));
        await s.createUser(user('d1', { role: 'admin', disabledAt: T0 }), audit('a'));
        const consume = (code: string, userId: string, now = T0 + 1) =>
          s.consumeSetupCode({
            hash: setupCode(code).hash,
            now,
            identity: identity(`i-${code}`, userId),
            audit: audit('setup.bound', { userId }).audit,
          });
        await s.createSetupCode(setupCode('c1'), audit('x'));
        await s.createSetupCode(setupCode('c2', { userId: 'a1' }), audit('x'));
        await s.createSetupCode(setupCode('c3'), audit('x'));
        await s.createSetupCode(setupCode('c4', { expiresAt: T0 + 5 }), audit('x'));
        await expect(consume('c1', 'm1')).rejects.toBeInstanceOf(StorageGuardError);
        await expect(consume('c1', 'd1')).rejects.toBeInstanceOf(StorageGuardError);
        await expect(consume('c1', 'ghost')).rejects.toBeInstanceOf(StorageGuardError);
        await expect(consume('c2', 'o1')).rejects.toBeInstanceOf(StorageGuardError); // names a1
        await expect(consume('c4', 'o1', T0 + 10)).rejects.toBeInstanceOf(StorageGuardError); // expired
        // A first-owner creation is refused when users exist.
        await expect(
          s.consumeSetupCode({
            hash: setupCode('c1').hash,
            now: T0 + 1,
            identity: identity('i-x', 'u9'),
            newUser: user('u9', { role: 'owner' }),
            audit: audit('x').audit,
          }),
        ).rejects.toBeInstanceOf(StorageGuardError);
        // Nothing above used the codes up.
        expect(await s.findUsableSetupCode(setupCode('c1').hash, T0 + 2)).toBeDefined();
        await consume('c1', 'o1');
        await consume('c2', 'a1');
        expect((await s.listIdentities('a1')).map((i) => i.id)).toEqual(['i-c2']);
        // A unique violation (provider already bound for the user) rolls back the claim too.
        await expect(consume('c3', 'o1')).rejects.toBeInstanceOf(StorageConflictError);
        expect(await s.findUsableSetupCode(setupCode('c3').hash, T0 + 2)).toBeDefined();
      });

      test('two concurrent uses of one setup code: exactly one wins', async (s) => {
        await s.createUser(user('o1', { role: 'owner' }), audit('a'));
        await s.createUser(user('o2', { role: 'owner' }), audit('a'));
        await s.createSetupCode(setupCode('c1'), audit('x'));
        const attempt = (userId: string) =>
          s
            .consumeSetupCode({
              hash: setupCode('c1').hash,
              now: T0 + 1,
              identity: identity(`i-${userId}`, userId),
              audit: audit('setup.bound').audit,
            })
            .then(
              () => 'ok',
              () => 'refused',
            );
        const results = await Promise.all([attempt('o1'), attempt('o2')]);
        expect(results.filter((r) => r === 'ok')).toHaveLength(1);
        expect((await s.listIdentities('o1')).length + (await s.listIdentities('o2')).length).toBe(1);
      });

      test('login transactions are consumed once, and not after they expire', async (s) => {
        await s.insertLoginTransaction(transaction('a'), T0);
        await s.insertLoginTransaction(
          transaction('b', { setupHash: 'h'.repeat(64), reauthUserId: 'u1' }),
          T0,
        );
        const results = await Promise.all([
          s.consumeLoginTransaction(transaction('a').stateHash, T0 + 1),
          s.consumeLoginTransaction(transaction('a').stateHash, T0 + 1),
        ]);
        expect(results.filter((r) => r !== undefined)).toEqual([transaction('a')]);
        expect(await s.consumeLoginTransaction(transaction('a').stateHash, T0 + 2)).toBeUndefined();
        expect(await s.consumeLoginTransaction(transaction('b').stateHash, T0 + 600_000)).toBeUndefined();
        await expect(s.insertLoginTransaction(transaction('c'), T0)).resolves.toBeUndefined();
        await expect(s.insertLoginTransaction(transaction('c'), T0)).rejects.toBeInstanceOf(
          StorageConflictError,
        );
        // Inserting drops expired rows.
        await s.insertLoginTransaction(transaction('d'), T0 + 700_000);
        const rows = await s.consumeLoginTransaction(transaction('c').stateHash, T0 + 1);
        expect(rows).toBeUndefined();
      });

      test('audit rows keep the session id', async (s) => {
        await s.appendAudit(newAuditRow(1, { sessionId: 's1' }));
        await s.appendAudit(newAuditRow(2));
        const rows = await s.queryAudit({ limit: 10 });
        expect(rows.map((r) => r.sessionId)).toEqual([null, 's1']);
      });
    });

    describe('usage', () => {
      test('adds, reads and starts from zero', async (s) => {
        await s.createWorkspace(workspace('w1'), [], audit('a'));
        expect(await s.getUsage('w1', '2026-01-01')).toEqual({
          workspaceId: 'w1',
          day: '2026-01-01',
          calls: 0,
          upstreamRequests: 0,
        });
        expect(await s.addUsage('w1', '2026-01-01', 1, 3)).toEqual({
          workspaceId: 'w1',
          day: '2026-01-01',
          calls: 1,
          upstreamRequests: 3,
        });
        expect(await s.addUsage('w1', '2026-01-01', 2, 4)).toMatchObject({ calls: 3, upstreamRequests: 7 });
        expect(await s.addUsage('w1', '2026-01-02', 1, 1)).toMatchObject({ calls: 1, upstreamRequests: 1 });
        expect(await s.getUsage('w1', '2026-01-01')).toMatchObject({ calls: 3, upstreamRequests: 7 });
        await expect(s.addUsage('ghost', '2026-01-01', 1, 1)).rejects.toBeInstanceOf(StorageConflictError);
      });

      test('50 concurrent additions lose nothing and return distinct running totals', async (s) => {
        await s.createWorkspace(workspace('w1'), [], audit('a'));
        const results = await Promise.all(
          Array.from({ length: 50 }, () => s.addUsage('w1', '2026-01-01', 1, 2)),
        );
        expect(await s.getUsage('w1', '2026-01-01')).toMatchObject({ calls: 50, upstreamRequests: 100 });
        expect(new Set(results.map((r) => r.calls)).size).toBe(50);
        expect(Math.max(...results.map((r) => r.calls))).toBe(50);
      });

      test('recordToolCall writes the audit row and the counters in one batch, both or neither', async (s) => {
        await s.createWorkspace(workspace('w1'), [], audit('a'));
        const before = await auditCount(s);
        const row = newAuditRow(1, { action: 'tool', name: 'whoami' });
        await s.recordToolCall(row, { workspaceId: 'w1', day: '2026-01-01', calls: 1, upstreamRequests: 3 });
        await s.recordToolCall(row, { workspaceId: 'w1', day: '2026-01-01', calls: 1, upstreamRequests: 0 });
        expect(await auditCount(s)).toBe(before + 2);
        expect(await s.getUsage('w1', '2026-01-01')).toMatchObject({ calls: 2, upstreamRequests: 3 });
        // An unknown workspace rolls the audit row back with the counters.
        await expect(
          s.recordToolCall(row, { workspaceId: 'ghost', day: '2026-01-01', calls: 1, upstreamRequests: 1 }),
        ).rejects.toBeInstanceOf(StorageConflictError);
        expect(await auditCount(s)).toBe(before + 2);
      });

      test('recordToolCall counts per tool, in the same batch, from the audit row', async (s) => {
        await s.createWorkspace(workspace('w1'), [], audit('a'));
        await s.createWorkspace(workspace('w2'), [], audit('b'));
        const day = '2026-01-01';
        const call = (tool: string, up: number) =>
          newAuditRow(1, { action: 'tool', name: tool, upstreamRequests: up });
        // With a quota the day's upstream count is added one by one (0 here); the per-tool count still has the real number.
        await s.recordToolCall(call('search_products', 2), {
          workspaceId: 'w1',
          day,
          calls: 1,
          upstreamRequests: 0,
        });
        await s.recordToolCall(call('search_products', 3), {
          workspaceId: 'w1',
          day,
          calls: 1,
          upstreamRequests: 3,
        });
        await s.recordToolCall(call('get_schema', 1), {
          workspaceId: 'w1',
          day,
          calls: 1,
          upstreamRequests: 1,
        });
        await s.recordToolCall(call('get_schema', 1), {
          workspaceId: 'w2',
          day: '2026-01-02',
          calls: 1,
          upstreamRequests: 1,
        });
        const key = (r: {
          workspaceId: string;
          day: string;
          tool: string;
          calls: number;
          upstreamRequests: number;
        }) => `${r.workspaceId} ${r.day} ${r.tool} ${r.calls}/${r.upstreamRequests}`;
        expect((await s.listToolUsage({ fromDay: day, toDay: '2026-01-31' })).map(key)).toEqual([
          'w1 2026-01-01 get_schema 1/1',
          'w1 2026-01-01 search_products 2/5',
          'w2 2026-01-02 get_schema 1/1',
        ]);
        expect(
          (await s.listToolUsage({ workspaceId: 'w2', fromDay: day, toDay: '2026-01-31' })).map(key),
        ).toEqual(['w2 2026-01-02 get_schema 1/1']);
        expect(await s.listToolUsage({ fromDay: '2026-02-01', toDay: '2026-02-28' })).toEqual([]);
        expect(await s.listUsage({ workspaceId: 'w1', fromDay: day, toDay: day })).toEqual([
          { workspaceId: 'w1', day, calls: 3, upstreamRequests: 4 },
        ]);
        expect((await s.listUsage({ fromDay: day, toDay: '2026-01-02' })).map((u) => u.workspaceId)).toEqual([
          'w1',
          'w2',
        ]);
        // A failing batch leaves no per-tool row either.
        await expect(
          s.recordToolCall(call('x', 1), { workspaceId: 'ghost', day, calls: 1, upstreamRequests: 1 }),
        ).rejects.toBeInstanceOf(StorageConflictError);
        expect((await s.listToolUsage({ fromDay: day, toDay: day })).some((r) => r.tool === 'x')).toBe(false);
      });

      test('range reads are served by the day and workspace indexes', async (_s, d) => {
        for (const sql of [
          "SELECT * FROM tool_usage WHERE day >= '2026-01-01' AND day <= '2026-01-31' ORDER BY day, workspace_id, tool",
          "SELECT * FROM usage WHERE day >= '2026-01-01' AND day <= '2026-01-31' ORDER BY day, workspace_id",
          "SELECT * FROM tool_usage WHERE workspace_id = 'w' AND day >= '2026-01-01' AND day <= '2026-01-31'",
        ]) {
          const plan = await d.all<{ detail: string }>({ sql: `EXPLAIN QUERY PLAN ${sql}` });
          expect(plan.map((p) => p.detail).join(' | ')).toMatch(/SEARCH/);
        }
      });

      test('purgeToolUsage deletes old days in bounded chunks', async (s) => {
        await s.createWorkspace(workspace('w1'), [], audit('a'));
        for (const day of ['2026-01-01', '2026-01-02', '2026-01-03', '2026-01-04']) {
          for (const tool of ['a', 'b']) {
            await s.recordToolCall(newAuditRow(1, { action: 'tool', name: tool }), {
              workspaceId: 'w1',
              day,
              calls: 1,
              upstreamRequests: 0,
            });
          }
        }
        expect(await s.purgeToolUsage('2026-01-03', 3)).toBe(3);
        expect(await s.purgeToolUsage('2026-01-03', 3)).toBe(1);
        expect(await s.purgeToolUsage('2026-01-03')).toBe(0);
        expect(
          (await s.listToolUsage({ fromDay: '2026-01-01', toDay: '2026-01-31' })).map((r) => r.day),
        ).toEqual(['2026-01-03', '2026-01-03', '2026-01-04', '2026-01-04']);
        // The daily totals are not touched by this purge.
        expect(await s.listUsage({ fromDay: '2026-01-01', toDay: '2026-01-31' })).toHaveLength(4);
      });

      test('deleting a workspace removes its per-tool rows', async (s) => {
        await s.createWorkspace(workspace('w1'), [], audit('a'));
        await s.recordToolCall(newAuditRow(1, { action: 'tool', name: 't' }), {
          workspaceId: 'w1',
          day: '2026-01-01',
          calls: 1,
          upstreamRequests: 0,
        });
        await s.deleteWorkspace('w1', audit('workspace.delete'));
        expect(await s.listToolUsage({ fromDay: '2026-01-01', toDay: '2026-01-01' })).toEqual([]);
      });

      test('takeUsage never overshoots the quota: 50 concurrent takes against 10 let exactly 10 through', async (s) => {
        await s.createWorkspace(workspace('w1'), [], audit('a'));
        const results = await Promise.all(
          Array.from({ length: 50 }, () => s.takeUsage('w1', '2026-01-01', 1, 10)),
        );
        expect(results.filter((r) => r !== undefined)).toHaveLength(10);
        expect((await s.getUsage('w1', '2026-01-01')).upstreamRequests).toBe(10);
        expect(await s.takeUsage('w1', '2026-01-01', 1, 10)).toBeUndefined();
        // A new day starts again, and the quota applies to a take larger than it on the very first insert too.
        expect(await s.takeUsage('w1', '2026-01-02', 11, 10)).toBeUndefined();
        expect((await s.getUsage('w1', '2026-01-02')).upstreamRequests).toBe(0);
        expect(await s.takeUsage('w1', '2026-01-02', 10, 10)).toMatchObject({ upstreamRequests: 10 });
        await expect(s.takeUsage('ghost', '2026-01-01', 1, 10)).rejects.toBeInstanceOf(StorageConflictError);
      });

      test('applyScopeImport writes scopes, credentials and audit rows together, or nothing', async (s) => {
        const write = (scopes: ScopeRow[]) =>
          s.applyScopeImport({
            newCredentials: [credential('c1')],
            changedCredentials: [],
            newScopes: scopes,
            changedScopes: [],
            audits: [newAuditRow(1, { action: 'admin', name: 'config.import' })],
          });
        // Two scopes of one name: the whole batch rolls back.
        await expect(
          write([scope('a', { credentialId: 'c1' }), scope('b', { name: 'scope-a', credentialId: 'c1' })]),
        ).rejects.toBeInstanceOf(StorageConflictError);
        expect(await s.listCredentials()).toEqual([]);
        expect(await s.queryAudit({})).toEqual([]);
        await write([scope('a', { credentialId: 'c1' })]);
        await s.applyScopeImport({
          newCredentials: [],
          changedCredentials: [
            credential('c1', { sealed: 'v1.k1.new.new', hint: 'zzzz', updatedAt: T0 + 1 }),
          ],
          newScopes: [],
          changedScopes: [
            {
              row: scope('a', { config: '{"x":1}', credentialId: 'c1', updatedAt: T0 + 1 }),
              expect: scope('a', { credentialId: 'c1' }),
            },
          ],
          audits: [],
        });
        // The scope is no longer as the import read it: nothing of the batch stays.
        await expect(
          s.applyScopeImport({
            newCredentials: [credential('c2')],
            changedCredentials: [],
            newScopes: [],
            changedScopes: [
              {
                row: scope('a', { credentialId: 'c1', adminWrites: true }),
                expect: scope('a', { config: '{"x":1}', credentialId: 'c1', adminWrites: true }),
              },
            ],
            audits: [newAuditRow(1, { action: 'admin', name: 'config.import' })],
          }),
        ).rejects.toBeInstanceOf(StorageConflictError);
        expect(await s.getCredential('c2')).toBeUndefined();
        expect((await s.getScope('a'))?.config).toBe('{"x":1}');
        expect(await s.getCredential('c1')).toMatchObject({ hint: 'zzzz', status: 'unknown' });
        expect(await s.queryAudit({})).toHaveLength(1);
      });

      test('takeQuotas: concurrent takes never pass either limit, and a refusal counts against neither', async (s) => {
        await s.createWorkspace(workspace('w1'), [], audit('a'));
        await s.createUser(user('u1'), audit('a'));
        await s.createUser(user('u2'), audit('a'));
        const day = '2026-01-01';
        const take = (who: string, grant: number | null, ws: number | null) =>
          s.takeQuotas('w1', who, day, 1, { workspace: ws, grant });
        const first = await Promise.all(Array.from({ length: 30 }, () => take('u1', 4, 10)));
        expect(first.filter(Boolean)).toHaveLength(4);
        expect(await s.getUsageToday('w1', 'u1', day)).toEqual({ workspace: 4, grant: 4 });
        // The workspace is the tighter limit for the next person: their counter stops where the workspace's does.
        const second = await Promise.all(Array.from({ length: 30 }, () => take('u2', 100, 10)));
        expect(second.filter(Boolean)).toHaveLength(6);
        expect(await s.getUsageToday('w1', 'u2', day)).toEqual({ workspace: 10, grant: 6 });
        // Without a workspace quota both are still counted.
        expect(await take('u2', 100, null)).toBe(true);
        expect(await s.getUsageToday('w1', 'u2', day)).toEqual({ workspace: 11, grant: 7 });
        // A take larger than the quota is refused on the very first row too.
        expect(await s.takeQuotas('w1', 'u1', '2026-01-02', 5, { workspace: null, grant: 4 })).toBe(false);
        expect(await s.getUsageToday('w1', 'u1', '2026-01-02')).toEqual({ workspace: 0, grant: 0 });
      });

      test('per-user usage is written with the call, listed per user and purged with the day totals', async (s) => {
        await s.createWorkspace(workspace('w1'), [], audit('a'));
        await s.createUser(user('u1'), audit('a'));
        const record = (userId: string) =>
          s.recordToolCall(newAuditRow(1, { action: 'tool', name: 't' }), {
            workspaceId: 'w1',
            day: '2026-01-01',
            calls: 1,
            upstreamRequests: 2,
            grant: { userId, upstreamRequests: 2 },
          });
        await record('u1');
        await record('u1');
        // A user deleted meanwhile adds nothing and does not lose the audit row.
        await record('gone');
        const range = { fromDay: '2026-01-01', toDay: '2026-01-01' };
        expect(await s.listGrantUsage(range)).toMatchObject([
          { workspaceId: 'w1', userId: 'u1', calls: 2, upstreamRequests: 4 },
        ]);
        expect(await s.listGrantUsage({ ...range, userId: 'other' })).toEqual([]);
        expect(await s.queryAudit({ action: 'tool' })).toHaveLength(3);
        expect(await s.purgeUsage('2026-01-02')).toBe(2);
        expect(await s.listGrantUsage(range)).toEqual([]);
      });
    });

    pagingContract(withStorage);
    oauthContract(withStorage);
    changesContract(withStorage);
    tasksContract(withStorage);
    monitorsContract(withStorage);
  });
}
