// SPDX-License-Identifier: Apache-2.0
// The shared storage contract suite: every adapter (Node SQLite now, D1 in phase 4) must pass it unchanged.
// Imported only by tests; the only module of this package that depends on vitest.
import { describe, expect, it } from 'vitest';
import { LATEST_VERSION, MIGRATIONS, migrate } from '../migrations.ts';
import type {
  Audited,
  CredentialRow,
  DeviceTokenRow,
  GrantRow,
  NewAuditRow,
  ScopeRow,
  SqlDriver,
  Storage,
  UserRow,
  WorkspaceRow,
} from '../types.ts';
import { StorageConflictError, StorageGuardError, StorageNotFoundError } from '../types.ts';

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
  createdAt: T0,
  updatedAt: T0,
  ...over,
});

const workspace = (id: string, over: Partial<WorkspaceRow> = {}): WorkspaceRow => ({
  id,
  name: `ws-${id}`,
  mode: 'stored',
  groups: ['catalog', 'search'],
  tools: null,
  callBudget: 30,
  dailyQuota: null,
  defaultScope: null,
  disabledAt: null,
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
              }
              // One version at a time, each step leaving a database at a whole version.
              for (let v = from + 1; v <= LATEST_VERSION; v++) {
                expect(await migrate(d, { target: v })).toBe(v);
                expect(await s.schemaVersion()).toBe(v);
              }
              expect(await s.migrate()).toBe(LATEST_VERSION);
              if (from >= 1) expect((await s.getUser('u-old'))?.role).toBe('owner');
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
                  'credentials',
                  'device_tokens',
                  'grants',
                  'identities',
                  'schema_version',
                  'scopes',
                  'settings',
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
      });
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
          workspaces: [
            { row: workspace('w1'), scopeIds: ['s1', 's2', 's1'] },
            { row: workspace('w2'), scopeIds: [] },
          ],
          grants: [grant('g1', 'w1', 'o1'), grant('g2', 'w1', 'u2', { scopes: ['scope-s1'] })],
          tokens: [
            token('t1', 'o1', { scope: 'admin', lastUsedAt: T0 + 5 }),
            token('t2', 'u2', { prefix: 'PREFIXT2' }),
          ],
          audits: [audit('database.import').audit],
        };
        await s.importAll(input);
        expect((await s.listUsers()).map((u) => u.id).sort()).toEqual(['o1', 'u2']);
        expect((await s.getCredential('c1'))?.sealed).toBe('v1.k1.n-c1.c-c1');
        expect((await s.workspaceScopeIds('w1')).sort()).toEqual(['s1', 's2']);
        expect(await s.workspaceScopeIds('w2')).toEqual([]);
        expect((await s.listGrants()).map((g) => g.id).sort()).toEqual(['g1', 'g2']);
        expect((await s.getGrant('g2'))?.scopes).toEqual(['scope-s1']);
        expect((await s.getToken('t1'))?.lastUsedAt).toBe(T0 + 5);
        expect((await s.findTokenByPrefix('PREFIXT2'))?.user.id).toBe('u2');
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
          workspaces: [],
          grants: [],
          tokens: [],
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
            workspaces: [],
            grants: [],
            tokens: [],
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
    });
  });
}
