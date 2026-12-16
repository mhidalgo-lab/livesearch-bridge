// SPDX-License-Identifier: Apache-2.0
// The keyset-paging part of the storage contract (admin panel lists). Called from `storageContract`.
import { expect, it } from 'vitest';
import { type Audited, type SqlDriver, type Storage, userPageKey } from '../types.ts';

const T0 = 1_800_000_000_000;
const audit = (): Audited => ({
  audit: {
    at: T0,
    requestId: 'req-page',
    userId: null,
    tokenId: null,
    workspaceId: null,
    scopes: [],
    action: 'admin',
    name: 'seed',
    target: null,
    argNames: [],
    upstreamRequests: 0,
    durationMs: 1,
    outcome: 'ok',
    keyFingerprint: null,
  },
});

type Body = (s: Storage, driver: SqlDriver) => Promise<void>;
const pad = (n: number): string => String(n).padStart(3, '0');

export function pagingContract(withStorage: (body: Body) => Promise<void>): void {
  const test = (title: string, body: Body): void => {
    it(`keyset paging: ${title}`, () => withStorage(body));
  };

  const users = async (s: Storage, n: number): Promise<void> => {
    for (let i = 1; i <= n; i++) {
      await s.createUser(
        {
          id: `u${pad(i)}`,
          email: `u${i}@example.test`,
          name: `User ${i}`,
          role: i === 1 ? 'owner' : 'member',
          disabledAt: null,
          createdAt: T0,
        },
        audit(),
      );
    }
  };

  // Users are paged by (created_at, id): ids here are NOT in creation order, and two users share a timestamp.
  const mixed = async (s: Storage): Promise<string[]> => {
    const order: Array<[string, number]> = [
      ['zz-first', T0],
      ['mm-second', T0 + 1],
      ['aa-third', T0 + 1],
      ['bb-fourth', T0 + 2],
      ['yy-fifth', T0 + 3],
      ['cc-sixth', T0 + 3],
      ['xx-seventh', T0 + 4],
    ];
    for (const [id, createdAt] of order) {
      await s.createUser(
        {
          id,
          email: `${id}@example.test`,
          name: id,
          role: id === 'zz-first' ? 'owner' : 'member',
          disabledAt: null,
          createdAt,
        },
        audit(),
      );
    }
    // Ties on the timestamp break by id.
    return ['zz-first', 'aa-third', 'mm-second', 'bb-fourth', 'cc-sixth', 'yy-fifth', 'xx-seventh'];
  };

  test('users page forwards and backwards by (created_at, id), with no overlap or gap', async (s) => {
    const ids = await mixed(s);
    const p1 = await s.listUsersPage({ limit: 3 });
    expect(p1.items.map((u) => u.id)).toEqual(ids.slice(0, 3));
    expect(p1.more).toBe(true);
    const last1 = p1.items[2] as (typeof p1.items)[number];
    const p2 = await s.listUsersPage({ limit: 3, after: userPageKey(last1) });
    expect(p2.items.map((u) => u.id)).toEqual(ids.slice(3, 6));
    expect(p2.more).toBe(true);
    const last2 = p2.items[2] as (typeof p2.items)[number];
    const p3 = await s.listUsersPage({ limit: 3, after: userPageKey(last2) });
    expect(p3.items.map((u) => u.id)).toEqual(ids.slice(6));
    expect(p3.more).toBe(false);
    // Backwards: the rows just before a key, still in ascending order.
    const first3 = p3.items[0] as (typeof p3.items)[number];
    const back = await s.listUsersPage({ limit: 3, before: userPageKey(first3) });
    expect(back.items.map((u) => u.id)).toEqual(ids.slice(3, 6));
    expect(back.more).toBe(true);
    const firstOf2 = p2.items[0] as (typeof p2.items)[number];
    const first = await s.listUsersPage({ limit: 3, before: userPageKey(firstOf2) });
    expect(first.items.map((u) => u.id)).toEqual(ids.slice(0, 3));
    expect(first.more).toBe(false);
  });

  test('users: an empty table, an unknown key, a malformed key and limits at the edges', async (s) => {
    expect(await s.listUsersPage()).toEqual({ items: [], more: false });
    await users(s, 3);
    expect((await s.listUsersPage({ after: `${T0 + 1}:a` })).items).toEqual([]);
    expect((await s.listUsersPage({ limit: 0 })).items).toHaveLength(1);
    expect((await s.listUsersPage({ limit: 10_000 })).items).toHaveLength(3);
    // A key that is not a row still gives the neighbours (all three share T0, so ids order them).
    expect((await s.listUsersPage({ after: `${T0}:u001a`, limit: 1 })).items.map((u) => u.id)).toEqual([
      'u002',
    ]);
    await expect(s.listUsersPage({ after: 'nonsense' })).rejects.toThrow();
  });

  test('credentials, scopes and workspaces page by name', async (s) => {
    for (const n of ['c', 'a', 'b']) {
      await s.createCredential(
        {
          id: `id-${n}`,
          name: `cred-${n}`,
          kind: 'storefront-key',
          sealed: `v1.k1.n.${n}`,
          hint: '…abcd',
          status: 'unknown',
          statusCode: null,
          checkedAt: null,
          createdAt: T0,
          updatedAt: T0,
        },
        audit(),
      );
      await s.createScope(
        {
          id: `sid-${n}`,
          name: `scope-${n}`,
          config: '{}',
          credentialId: null,
          createdAt: T0,
          updatedAt: T0,
        },
        audit(),
      );
      await s.createWorkspace(
        {
          id: `wid-${n}`,
          name: `ws-${n}`,
          mode: 'stored',
          groups: ['search'],
          tools: null,
          callBudget: 5,
          dailyQuota: null,
          memberScopes: false,
          defaultScope: null,
          disabledAt: null,
          createdAt: T0,
          updatedAt: T0,
        },
        n === 'c' ? [] : n === 'b' ? ['sid-b', 'sid-c'] : ['sid-a'],
        audit(),
      );
    }
    const c1 = await s.listCredentialsPage({ limit: 2 });
    expect(c1.items.map((c) => c.name)).toEqual(['cred-a', 'cred-b']);
    expect(c1.more).toBe(true);
    expect((await s.listCredentialsPage({ after: 'cred-b' })).items.map((c) => c.name)).toEqual(['cred-c']);
    expect((await s.listScopesPage({ limit: 2 })).items.map((x) => x.name)).toEqual(['scope-a', 'scope-b']);
    expect((await s.listScopesPage({ before: 'scope-c', limit: 1 })).items.map((x) => x.name)).toEqual([
      'scope-b',
    ]);
    const w = await s.listWorkspacesPage({ limit: 2 });
    expect(w.items.map((x) => x.name)).toEqual(['ws-a', 'ws-b']);
    // Scope names of the whole page in one call, by workspace id, sorted.
    const names = await s.workspaceScopeNamesBetween('ws-a', 'ws-b');
    expect(names).toEqual({ 'wid-a': ['scope-a'], 'wid-b': ['scope-b', 'scope-c'] });
    expect(await s.workspaceScopeNamesBetween('ws-x', 'ws-z')).toEqual({});
  });

  test('grants page with names, and filter by workspace or user', async (s) => {
    await users(s, 3);
    for (const n of ['a', 'b']) {
      await s.createWorkspace(
        {
          id: `w${n}`,
          name: `ws-${n}`,
          mode: 'stored',
          groups: ['search'],
          tools: null,
          callBudget: 5,
          dailyQuota: null,
          memberScopes: false,
          defaultScope: null,
          disabledAt: null,
          createdAt: T0,
          updatedAt: T0,
        },
        [],
        audit(),
      );
    }
    let i = 0;
    for (const [w, u] of [
      ['wa', 'u001'],
      ['wa', 'u002'],
      ['wb', 'u002'],
      ['wa', 'u003'],
    ] as const) {
      await s.createGrant(
        {
          id: `g${++i}`,
          workspaceId: w,
          userId: u,
          scopes: null,
          groups: null,
          tools: null,
          callBudget: null,
          createdAt: T0,
        },
        audit(),
      );
    }
    const all = await s.listGrantsPage(undefined, { limit: 3 });
    expect(all.items.map((g) => g.id)).toEqual(['g1', 'g2', 'g3']);
    expect(all.more).toBe(true);
    expect(all.items[0]).toMatchObject({ userName: 'User 1', workspaceName: 'ws-a' });
    expect((await s.listGrantsPage(undefined, { after: 'g3' })).items.map((g) => g.id)).toEqual(['g4']);
    const ofWs = await s.listGrantsPage({ workspaceId: 'wa' }, { limit: 2 });
    expect(ofWs.items.map((g) => g.id)).toEqual(['g1', 'g2']);
    expect(ofWs.more).toBe(true);
    const ofUser = await s.listGrantsPage({ userId: 'u002' });
    expect(ofUser.items.map((g) => g.workspaceName)).toEqual(['ws-a', 'ws-b']);
    expect(ofUser.more).toBe(false);
  });

  test('tokens page with the user, filter by user, and an admin sees members and self only', async (s) => {
    await users(s, 3);
    await s.createUser(
      { id: 'adm', email: null, name: 'Admin', role: 'admin', disabledAt: null, createdAt: T0 },
      audit(),
    );
    let i = 0;
    for (const u of ['u001', 'u002', 'u002', 'u003', 'adm']) {
      i++;
      await s.createToken(
        {
          id: `t${i}`,
          userId: u,
          name: `token ${i}`,
          scope: 'mcp',
          prefix: `PREF000${i}`,
          hash: `h${i}`.padEnd(64, '0'),
          createdAt: T0,
          expiresAt: T0 + 1000,
          lastUsedAt: null,
          revokedAt: null,
        },
        audit(),
      );
    }
    const page = await s.listTokensPage(undefined, { limit: 2 });
    expect(page.items.map((t) => t.id)).toEqual(['t1', 't2']);
    expect(page.more).toBe(true);
    expect(page.items[0]).toMatchObject({ userName: 'User 1', userRole: 'owner' });
    expect((await s.listTokensPage({ userId: 'u002' })).items.map((t) => t.id)).toEqual(['t2', 't3']);
    const forAdmin = await s.listTokensPage({ memberOrSelf: 'adm' });
    expect(forAdmin.items.map((t) => t.id)).toEqual(['t2', 't3', 't4', 't5']);
  });

  test('a page is one query whatever the table size', async (s, driver) => {
    await users(s, 30);
    let queries = 0;
    const counting: SqlDriver = {
      all: (st) => {
        queries++;
        return driver.all(st);
      },
      run: (st) => driver.run(st),
      batch: (st) => driver.batch(st),
      close: () => driver.close(),
    };
    const { createSqlStorage } = await import('../sql-storage.ts');
    const counted = createSqlStorage(counting);
    await counted.listUsersPage({ limit: 5 });
    await counted.listUsersPage({ limit: 5, after: `${T0}:u020` });
    expect(queries).toBe(2);
  });
}
