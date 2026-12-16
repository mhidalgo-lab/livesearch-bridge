// SPDX-License-Identifier: Apache-2.0
// Regression tests for the authorization and cost audit of the panel API: probes of personal scopes are claimed
// atomically, paced and rate limited; a stale session cannot mint a durable identity; list routes cost a bounded
// number of queries (ADR-0017, ADR-0018, T44, T45).
import { sha256Hex } from '@livesearch-bridge/auth';
import { Hono } from 'hono';
import { afterEach, describe, expect, it } from 'vitest';
import { FakeGitHub } from '../../auth/test/helpers/fake-idp.ts';
import { callAdminApi, createTokenBucketLimiter, type RateLimiter } from '../src/index.ts';
import { FAKE_ENVIRONMENT_ID, FAKE_STORE, type Harness, HOST, makeHarness, noAudit } from './harness.ts';

const ORIGIN = `http://${HOST}`;
const KEY = 'lb-test-key-mine-aaaa-0001';
const CONFIG = {
  environment: 'production',
  api: 'catalog-service',
  environmentId: FAKE_ENVIRONMENT_ID,
  ...FAKE_STORE,
  customerGroup: '0',
};
const OTHER_CONFIG = { ...CONFIG, customerGroup: '1' };

/** A stand-in panel that forwards `/admin/api/*` to the admin API as the signed-in session (as the real panel does). */
function stubPanel(): Hono<any> {
  const panel = new Hono<any>();
  panel.all('/api/*', async (c) => {
    const url = new URL(c.req.url);
    const method = (c.req.method === 'GET' ? 'GET' : url.searchParams.get('m')) as any;
    const path = url.pathname.replace(/^\/admin\/api/, '') + (url.searchParams.get('q') ?? '');
    let body: unknown;
    if (c.req.method === 'POST') {
      const j = new URLSearchParams(await c.req.text()).get('json');
      if (j) body = JSON.parse(j);
    }
    return c.json(await callAdminApi(c, method, path, body));
  });
  return panel;
}

const open_: Harness[] = [];
afterEach(async () => {
  await Promise.all(open_.splice(0).map((h) => h.close()));
});

async function setup(options: { rateLimiter?: RateLimiter } = {}) {
  const gh = new FakeGitHub();
  const h = await makeHarness({
    admin: true,
    identityEnv: {
      LB_PUBLIC_URL: ORIGIN,
      LB_GITHUB_CLIENT_ID: 'x',
      LB_GITHUB_CLIENT_SECRET: gh.clientSecret,
    },
    identityFetch: gh.fetch,
    panel: stubPanel(),
    ...options,
  });
  open_.push(h);
  const secrets = new Map<string, string>();
  /** A user with a session whose sign-in is `ageMs` old (older than 10 minutes is "stale"). */
  const login = async (id: string, role: 'member' | 'admin' | 'owner', ageMs = 0): Promise<void> => {
    await h.storage.createUser(
      { id, email: null, name: id, role, disabledAt: null, createdAt: h.clock.now() },
      noAudit(),
    );
    const secret = `${id}-`.padEnd(43, 's');
    const now = h.clock.now();
    await h.storage.createSession(
      {
        id: `ses-${id}`,
        userId: id,
        hash: await sha256Hex(secret),
        csrf: id.padEnd(43, 'c'),
        provider: 'github',
        tokenId: null,
        createdAt: now,
        lastSeenAt: now,
        authAt: now - ageMs,
        expiresAt: now + 3_600_000,
        revokedAt: null,
      },
      5,
      now,
      noAudit(),
    );
    secrets.set(id, secret);
  };
  const as = async (id: string, method: string, path: string, body?: unknown): Promise<any> => {
    const res =
      method === 'GET'
        ? await h.request(`/admin/api${path}`, {
            headers: { cookie: `lb_session=${secrets.get(id)}`, host: HOST },
          })
        : await h.request(`/admin/api${path}?m=${method}`, {
            method: 'POST',
            headers: {
              cookie: `lb_session=${secrets.get(id)}`,
              host: HOST,
              'content-type': 'application/x-www-form-urlencoded',
              origin: ORIGIN,
              'sec-fetch-site': 'same-origin',
            },
            body: new URLSearchParams({
              _csrf: id.padEnd(43, 'c'),
              json: body === undefined ? '' : JSON.stringify(body),
            }).toString(),
          });
    return res.json();
  };
  return { h, login, as };
}

const STALE = 3_600_000;

describe('probes of a personal scope', () => {
  async function withScope(options: { rateLimiter?: RateLimiter } = {}) {
    const s = await setup(options);
    await s.login('m1', 'member');
    await s.h.addWorkspace('main', 'm1', { memberScopes: true });
    const created = await s.as('m1', 'POST', '/me/scopes', { name: 'mine', config: CONFIG, key: KEY });
    expect(created.status).toBe(201);
    return { ...s, id: created.body.id as string, upstream: () => s.h.upstreamKeys.length };
  }

  it('a patch that changes nothing neither saves nor probes', async () => {
    const { as, id, upstream } = await withScope();
    const before = upstream();
    for (let i = 0; i < 8; i++) {
      const r = await as('m1', 'PATCH', `/me/scopes/${id}`, { config: CONFIG });
      expect(r.status).toBe(200);
      expect(r.body.check).toBeNull();
    }
    expect(upstream()).toBe(before);
  });

  it('a patch that changes the configuration probes once; the next one inside the interval is saved without a probe', async () => {
    const { as, id, upstream, h } = await withScope();
    h.clock.advance(11_000);
    const before = upstream();
    const first = await as('m1', 'PATCH', `/me/scopes/${id}`, { config: OTHER_CONFIG });
    expect(first.status).toBe(200);
    expect(first.body.check).not.toBeNull();
    expect(upstream()).toBe(before + 1);
    const second = await as('m1', 'PATCH', `/me/scopes/${id}`, { config: CONFIG });
    expect(second.status).toBe(200);
    expect(second.body.check).toBeNull();
    expect(second.body.status).toBe('unknown');
    expect(upstream()).toBe(before + 1);
    expect(JSON.parse((await h.storage.getMemberScope(id))?.config ?? '{}')).toMatchObject({
      customerGroup: '0',
    });
    // A change does not reset the interval: the explicit check still waits for it.
    expect((await as('m1', 'POST', `/me/scopes/${id}/test`)).status).toBe(409);
    h.clock.advance(11_000);
    expect((await as('m1', 'POST', `/me/scopes/${id}/test`)).status).toBe(200);
    expect(upstream()).toBe(before + 2);
  });

  it('replacing the key is paced the same way: saved at once, probed only when the interval allows', async () => {
    const { as, id, upstream, h } = await withScope();
    h.clock.advance(11_000);
    const before = upstream();
    const first = await as('m1', 'PUT', `/me/scopes/${id}/key`, { key: 'lb-test-key-new-cccc-0003' });
    expect(first.status).toBe(200);
    expect(first.body.check).not.toBeNull();
    const second = await as('m1', 'PUT', `/me/scopes/${id}/key`, { key: 'lb-test-key-new-dddd-0004' });
    expect(second.status).toBe(200);
    expect(second.body.check).toBeNull();
    expect(second.body.hint).toBe('…0004');
    expect(upstream()).toBe(before + 1);
  });

  it('parallel test calls: exactly one reaches the upstream', async () => {
    const { as, id, upstream, h } = await withScope();
    h.clock.advance(11_000);
    const before = upstream();
    const results = await Promise.all(
      Array.from({ length: 6 }, () => as('m1', 'POST', `/me/scopes/${id}/test`)),
    );
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    expect(results.filter((r) => r.status === 409)).toHaveLength(5);
    expect(upstream()).toBe(before + 1);
  });

  it('every probe is charged to the scope bucket and the one shared bucket of the user (429 when full)', async () => {
    const rateLimiter = createTokenBucketLimiter({ perMinute: { token: 1000, user: 1000, credential: 3 } });
    const { as, h } = await withScope({ rateLimiter });
    // The creation probe took 1 of the user's 3 units; two more scopes take the other two.
    const ids: string[] = [];
    for (const name of ['two', 'three']) {
      const r = await as('m1', 'POST', '/me/scopes', { name, config: CONFIG, key: KEY });
      ids.push(r.body?.id);
      if (name === 'two') expect(r.status).toBe(201);
    }
    // The shared bucket is empty: a further probe is refused with 429 and makes no upstream request.
    const before = h.upstreamKeys.length;
    h.clock.advance(11_000);
    const refused = await as('m1', 'POST', `/me/scopes/${ids[0]}/test`);
    expect(refused.status).toBe(429);
    expect(h.upstreamKeys.length).toBe(before);
  });

  it('an administrator test of a scope is spaced and claimed atomically too', async () => {
    const { h, login, as } = await setup();
    await login('adm', 'owner');
    await h.addUser('m1');
    await h.addWorkspace('main', 'm1');
    const scope = (await h.storage.listScopes())[0]!;
    h.clock.advance(11_000);
    const before = h.upstreamKeys.length;
    const results = await Promise.all(
      Array.from({ length: 4 }, () => as('adm', 'POST', `/scopes/${scope.id}/test`)),
    );
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    expect(h.upstreamKeys.length).toBe(before + 1);
  });
});

describe('personal scopes in tool calls share one bucket per user', () => {
  it('a user with several personal scopes cannot multiply the credential limit', async () => {
    const rateLimiter = createTokenBucketLimiter({ perMinute: { token: 1000, user: 1000, credential: 2 } });
    const h = await makeHarness({ rateLimiter });
    open_.push(h);
    const token = await h.addUser('u1');
    await h.addWorkspace('main', 'u1', { memberScopes: true });
    const { seal } = await import('@livesearch-bridge/auth');
    const now = h.clock.now();
    for (const name of ['a', 'b', 'c']) {
      await h.storage.createMemberScope(
        {
          id: `ms_${name}`,
          userId: 'u1',
          name,
          config: JSON.stringify(CONFIG),
          sealed: await seal(h.ring, 'member-scope', `ms_${name}`, KEY),
          hint: KEY.slice(-4),
          status: 'unknown',
          statusCode: null,
          checkedAt: null,
          createdAt: now,
          updatedAt: now,
        },
        noAudit(),
      );
    }
    const client = await h.connect('main', token);
    const search = (scope: string) => ({ name: 'search_products', arguments: { phrase: 'tent', scope } });
    const outcomes: boolean[] = [];
    for (const scope of ['a', 'b', 'c', 'a']) {
      const r = (await client.callTool(search(scope))) as { isError?: boolean };
      outcomes.push(r.isError === true);
    }
    // Each scope's own bucket holds 2 units and was used at most twice; the user's shared bucket (2) runs out.
    expect(outcomes).toEqual([false, false, true, true]);
  });
});

describe('a stale session cannot mint a durable identity', () => {
  it('needs a recent sign-in to create a user with an email, set an email, or create or change a grant', async () => {
    const { h, login, as } = await setup();
    await login('own', 'owner', STALE);
    await h.addUser('m2');
    await h.addWorkspace('main', 'm2');
    const wsId = 'ws_main';
    const reauth = (r: any): boolean => r.status === 403 && r.body.error?.code === 'LB_ADMIN_REAUTH_REQUIRED';

    expect(
      reauth(await as('own', 'POST', '/users', { name: 'e', email: 'e@example.com', role: 'member' })),
    ).toBe(true);
    expect((await as('own', 'POST', '/users', { name: 'plain', role: 'member' })).status).toBe(201);
    expect(reauth(await as('own', 'PATCH', '/users/m2', { email: 'x@example.com' }))).toBe(true);
    // Clearing an email moves the identity too; repeating the current value does not.
    expect((await as('own', 'PATCH', '/users/m2', { email: null })).status).toBe(200);
    await h.storage.updateUser('m2', { email: 'has@example.com' }, noAudit());
    expect(reauth(await as('own', 'PATCH', '/users/m2', { email: null }))).toBe(true);
    expect((await as('own', 'PATCH', '/users/m2', { email: 'has@example.com' })).status).toBe(200);
    await h.storage.updateUser('m2', { email: null }, noAudit());
    expect((await as('own', 'PATCH', '/users/m2', { name: 'renamed' })).status).toBe(200);
    expect(
      reauth(
        await as('own', 'POST', '/grants', {
          workspaceId: wsId,
          userId: 'own',
          scopes: null,
          groups: null,
          tools: null,
          callBudget: null,
        }),
      ),
    ).toBe(true);
    const grant = (await h.storage.listGrants({ userId: 'm2' }))[0]!;
    expect(reauth(await as('own', 'PATCH', `/grants/${grant.id}`, { callBudget: 5 }))).toBe(true);
    expect(await h.storage.getGrant(grant.id)).toMatchObject({ callBudget: grant.callBudget });
    // Nothing was written by the refused calls.
    expect((await h.storage.getUser('m2'))?.email).toBeNull();
  });

  it('a recent sign-in does the same things', async () => {
    const { h, login, as } = await setup();
    await login('own', 'owner');
    await h.addUser('m2');
    await h.addWorkspace('main', 'm2');
    expect(
      (await as('own', 'POST', '/users', { name: 'e', email: 'e@example.com', role: 'member' })).status,
    ).toBe(201);
    expect((await as('own', 'PATCH', '/users/m2', { email: 'x@example.com' })).status).toBe(200);
    const grant = (await h.storage.listGrants({ userId: 'm2' }))[0]!;
    expect((await as('own', 'PATCH', `/grants/${grant.id}`, { callBudget: 5 })).status).toBe(200);
  });

  it('a device token is unaffected (it has no sign-in to age)', async () => {
    const { h } = await setup();
    const token = await h.addUser('own', 'owner', 'admin');
    const res = await h.request('/admin/v1/users', {
      method: 'POST',
      token,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'e', email: 'e@example.com', role: 'member' }),
    });
    expect(res.status).toBe(201);
  });
});

describe('caps hold under parallel requests', () => {
  it('at most 10 personal scopes and 20 live tokens however many creates race', async () => {
    const { h, login, as } = await setup();
    await login('m1', 'member');
    await h.addWorkspace('main', 'm1', { memberScopes: true });
    const scopes = await Promise.all(
      Array.from({ length: 13 }, (_, i) =>
        as('m1', 'POST', '/me/scopes', { name: `s${i}`, config: CONFIG, key: KEY }),
      ),
    );
    expect(scopes.filter((r) => r.status === 201)).toHaveLength(10);
    expect(scopes.filter((r) => r.status === 409)).toHaveLength(3);
    expect(await h.storage.listMemberScopes('m1')).toHaveLength(10);
    const tokens = await Promise.all(
      Array.from({ length: 24 }, (_, i) => as('m1', 'POST', '/me/tokens', { name: `t${i}` })),
    );
    expect(tokens.filter((r) => r.status === 201)).toHaveLength(20);
    expect(await h.storage.countLiveTokens('m1', h.clock.now())).toBe(20);
  });
});

describe('list routes cost a bounded number of queries', () => {
  it('GET /me/grants for a user with 60 grants: one grant query, 50 rows', async () => {
    const { h, login, as } = await setup();
    await login('m1', 'member');
    for (let i = 0; i < 60; i++) await h.addWorkspace(`w${String(i).padStart(2, '0')}`, 'm1');
    await as('m1', 'GET', '/me'); // warm nothing; the session is authenticated per request
    const before = h.queries();
    const r = await as('m1', 'GET', '/me/grants');
    const used = h.queries() - before;
    expect(r.status).toBe(200);
    expect(r.body.items).toHaveLength(50);
    expect(r.body.items[0].workspace).toBe('w00');
    // Authentication of the session plus the one joined query; never one per grant.
    expect(used).toBeLessThanOrEqual(6);
  });

  it('the unpaged workspace list costs the same for 3 workspaces and for 30', async () => {
    const { h } = await setup();
    const token = await h.addUser('adm', 'admin', 'admin');
    const count = async (): Promise<{ n: number; items: unknown[] }> => {
      const before = h.queries();
      const res = await h.request('/admin/v1/workspaces', { token });
      const body = (await res.json()) as { items: Array<{ scopes: string[] }> };
      expect(body.items.every((w) => w.scopes.length === 1)).toBe(true);
      return { n: h.queries() - before, items: body.items };
    };
    for (let i = 0; i < 3; i++) await h.addWorkspace(`a${i}`, 'adm');
    const small = await count();
    for (let i = 0; i < 27; i++) await h.addWorkspace(`b${i}`, 'adm');
    const large = await count();
    expect(large.items).toHaveLength(30);
    expect(large.n).toBe(small.n);
  });
});

describe('audit and user paging', () => {
  it('the audit log gives a cursor only when there is a further page', async () => {
    const { h } = await setup();
    const token = await h.addUser('adm', 'admin', 'admin');
    const row = (i: number) => ({
      audit: {
        at: h.clock.now() + i,
        requestId: `r${i}`,
        userId: null,
        tokenId: null,
        workspaceId: null,
        scopes: [],
        action: 'admin' as const,
        name: 'zz.probe',
        target: null,
        argNames: [],
        upstreamRequests: 0,
        durationMs: 1,
        outcome: 'ok',
        keyFingerprint: null,
      },
    });
    for (let i = 0; i < 3; i++) await h.storage.appendAudit(row(i).audit);
    const get = async (q: string) =>
      (await (await h.request(`/admin/v1/audit?name=zz.probe&${q}`, { token })).json()) as {
        items: Array<{ id: number }>;
        nextBeforeId: number | null;
      };
    const exact = await get('limit=3');
    expect(exact.items).toHaveLength(3);
    expect(exact.nextBeforeId).toBeNull();
    const first = await get('limit=2');
    expect(first.items).toHaveLength(2);
    expect(first.nextBeforeId).toBe(first.items[1]!.id);
    const second = await get(`limit=2&beforeId=${first.nextBeforeId}`);
    expect(second.items).toHaveLength(1);
    expect(second.nextBeforeId).toBeNull();
  });

  it('users page by creation time then id, through opaque cursors, with no gap or repeat', async () => {
    const { h } = await setup();
    const token = await h.addUser('adm', 'admin', 'admin');
    const t = h.clock.now();
    // Random-looking ids that disagree with creation order, and ties on the timestamp.
    for (const [id, at] of [
      ['f0', t + 1],
      ['b9', t + 1],
      ['a1', t + 2],
      ['e5', t + 3],
      ['c3', t + 3],
    ] as const) {
      await h.storage.createUser(
        { id, email: null, name: id, role: 'member', disabledAt: null, createdAt: at },
        noAudit(),
      );
    }
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 10; i++) {
      const res = await h.request(`/admin/v1/users?limit=2${cursor === null ? '' : `&cursor=${cursor}`}`, {
        token,
      });
      const page = (await res.json()) as { items: Array<{ id: string }>; next: string | null };
      seen.push(...page.items.map((u) => u.id));
      cursor = page.next;
      if (cursor === null) break;
    }
    expect(seen).toEqual(['adm', 'b9', 'f0', 'a1', 'c3', 'e5']);
    const bad = await h.request('/admin/v1/users?cursor=bm9uc2Vuc2U', { token });
    expect(bad.status).toBe(400);
  });
});
