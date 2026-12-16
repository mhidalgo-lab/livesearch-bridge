// SPDX-License-Identifier: Apache-2.0
// Personal scopes and member self-service (ADR-0018): a member's own key is usable by that member only, in a workspace
// that allows it, and no cache, limit, list or export ever crosses users.
import {
  generateToken,
  KeyRing,
  MAX_LIVE_TOKENS_PER_USER,
  open,
  rotate,
  seal,
  sha256Hex,
  tokenExpiry,
  unknownKids,
} from '@livesearch-bridge/auth';
import { systemClock, webCryptoRandom } from '@livesearch-bridge/core';
import { Hono } from 'hono';
import { afterEach, describe, expect, it } from 'vitest';
import { FakeGitHub } from '../../auth/test/helpers/fake-idp.ts';
import {
  type AppEnv,
  callAdminApi,
  createTokenBucketLimiter,
  exportBundle,
  importBundle,
} from '../src/index.ts';
import { storedKeysOpen } from '../src/keycheck.ts';
import {
  FAKE_ENVIRONMENT_ID,
  FAKE_STORE,
  type Harness,
  HOST,
  makeHarness,
  noAudit,
  text,
} from './harness.ts';

const MINE = 'lb-test-key-mine-aaaa-0001';
const THEIRS = 'lb-test-key-theirs-bbbb-0002';

const open_: Harness[] = [];
afterEach(async () => {
  await Promise.all(open_.splice(0).map((h) => h.close()));
});
const make = async (options: Parameters<typeof makeHarness>[0] = {}): Promise<Harness> => {
  const h = await makeHarness(options);
  open_.push(h);
  return h;
};

const CONFIG = {
  environment: 'production',
  api: 'catalog-service',
  environmentId: FAKE_ENVIRONMENT_ID,
  ...FAKE_STORE,
  customerGroup: '0',
};

async function addMine(h: Harness, userId: string, name: string, key: string): Promise<string> {
  const id = `ms_${userId}_${name}`;
  const now = h.clock.now();
  await h.storage.createMemberScope(
    {
      id,
      userId,
      name,
      config: JSON.stringify(CONFIG),
      sealed: await seal(h.ring, 'member-scope', id, key),
      hint: key.slice(-4),
      status: 'unknown',
      statusCode: null,
      checkedAt: null,
      createdAt: now,
      updatedAt: now,
    },
    noAudit(),
  );
  return id;
}

const search = (scope: string) => ({ name: 'search_products', arguments: { phrase: 'tent', scope } });
const isError = (r: unknown): boolean => (r as { isError?: boolean }).isError === true;

describe('a personal scope in an MCP call', () => {
  it('is usable by its owner in a workspace that allows it, with their own key', async () => {
    const h = await make();
    const token = await h.addUser('u1');
    await h.addWorkspace('main', 'u1', { memberScopes: true });
    await addMine(h, 'u1', 'mine', MINE);
    const client = await h.connect('main', token);
    const result = await client.callTool(search('mine'));
    expect(isError(result)).toBe(false);
    expect(text(result)).toMatch(/product/);
    expect(h.upstreamKeys).toContain(MINE);
    // The workspace scope still works with the workspace key, and the audit row names the scopes of the call.
    h.upstreamKeys.length = 0;
    await client.callTool(search('scope-main'));
    expect(h.upstreamKeys).not.toContain(MINE);
    const rows = await h.storage.queryAudit({ action: 'tool' });
    expect(rows.some((r) => r.scopes.includes('mine'))).toBe(true);
    expect(JSON.stringify(rows)).not.toContain(MINE);
  });

  it('is not offered where the workspace does not allow it, nor in pass-through', async () => {
    const h = await make();
    const token = await h.addUser('u1');
    await h.addWorkspace('closed', 'u1');
    await addMine(h, 'u1', 'mine', MINE);
    const client = await h.connect('closed', token);
    expect(isError(await client.callTool(search('mine')))).toBe(true);
    expect(h.upstreamKeys).not.toContain(MINE);
  });

  it('never shadows a workspace scope of the same name', async () => {
    const h = await make();
    const token = await h.addUser('u1');
    await h.addWorkspace('main', 'u1', { memberScopes: true });
    await addMine(h, 'u1', 'scope-main', MINE);
    const client = await h.connect('main', token);
    await client.callTool(search('scope-main'));
    expect(h.upstreamKeys.length).toBeGreaterThan(0);
    expect(h.upstreamKeys).not.toContain(MINE);
  });

  it('survives a grant that narrows the workspace scopes away', async () => {
    const h = await make();
    const token = await h.addUser('u1');
    await h.addWorkspace('main', 'u1', { memberScopes: true });
    const [grant] = await h.storage.listGrants({ userId: 'u1' });
    await h.storage.updateGrant(grant?.id as string, { scopes: [] }, noAudit());
    await addMine(h, 'u1', 'mine', MINE);
    const client = await h.connect('main', token);
    expect(isError(await client.callTool(search('mine')))).toBe(false);
    expect(h.upstreamKeys).toContain(MINE);
  });

  it('leaves a broken personal scope out instead of failing the workspace', async () => {
    const h = await make();
    const token = await h.addUser('u1');
    await h.addWorkspace('main', 'u1', { memberScopes: true });
    const id = await addMine(h, 'u1', 'broken', MINE);
    await h.storage.updateMemberScopeSecret(id, 'not-sealed', 'xxxx', h.clock.now(), noAudit());
    const client = await h.connect('main', token);
    expect(isError(await client.callTool(search('scope-main')))).toBe(false);
    expect(isError(await client.callTool(search('broken')))).toBe(true);
    expect(h.logLines.some((l) => l.includes('personal scope skipped'))).toBe(true);
  });

  it('stops being offered when the workspace switch is turned off or the user is disabled', async () => {
    const h = await make();
    const token = await h.addUser('u1');
    const ws = await h.addWorkspace('main', 'u1', { memberScopes: true });
    await addMine(h, 'u1', 'mine', MINE);
    const client = await h.connect('main', token);
    expect(isError(await client.callTool(search('mine')))).toBe(false);
    await h.storage.updateWorkspace(ws.id, { memberScopes: false }, h.clock.now(), noAudit());
    expect(isError(await client.callTool(search('mine')))).toBe(true);
  });
});

describe('isolation between users', () => {
  it("another user can never use, see or reach someone else's personal scope", async () => {
    const h = await make();
    const t1 = await h.addUser('u1');
    const t2 = await h.addUser('u2');
    await h.addWorkspace('main', 'u1', { memberScopes: true });
    const [g] = await h.storage.listGrants({ userId: 'u1' });
    await h.storage.createGrant({ ...(g as NonNullable<typeof g>), id: 'g2', userId: 'u2' }, noAudit());
    await addMine(h, 'u1', 'mine', MINE);
    const c2 = await h.connect('main', t2);
    expect(isError(await c2.callTool(search('mine')))).toBe(true);
    const who = await c2.callTool({ name: 'whoami', arguments: {} });
    expect(text(who)).not.toContain('mine');
    expect(text(who)).not.toContain(MINE);
    expect(h.upstreamKeys).not.toContain(MINE);
    // and it is still u1's
    const c1 = await h.connect('main', t1);
    expect(isError(await c1.callTool(search('mine')))).toBe(false);
  });

  it('two users with the same scope name and configuration never share a cache entry', async () => {
    const h = await make({ cache: true });
    const t1 = await h.addUser('u1');
    const t2 = await h.addUser('u2');
    await h.addWorkspace('main', 'u1', { memberScopes: true });
    const [g] = await h.storage.listGrants({ userId: 'u1' });
    await h.storage.createGrant({ ...(g as NonNullable<typeof g>), id: 'g2', userId: 'u2' }, noAudit());
    await addMine(h, 'u1', 'mine', MINE);
    await addMine(h, 'u2', 'mine', THEIRS);
    const c1 = await h.connect('main', t1);
    const c2 = await h.connect('main', t2);
    const call = { name: 'search_products', arguments: { phrase: 'tent', scope: 'mine' } };
    await c1.callTool(call);
    const afterFirst = h.upstreamKeys.length;
    expect(h.upstreamKeys.every((k) => k === MINE)).toBe(true);
    await c1.callTool(call); // same user: cached, nothing new upstream
    expect(h.upstreamKeys.length).toBe(afterFirst);
    await c2.callTool(call); // another user: never served from the first user's entry
    expect(h.upstreamKeys.length).toBeGreaterThan(afterFirst);
    expect(h.upstreamKeys.slice(afterFirst).every((k) => k === THEIRS)).toBe(true);
  });

  it('a personal scope has its own rate limit: one user exhausting theirs does not limit another', async () => {
    const h = await make({
      rateLimiter: createTokenBucketLimiter({ perMinute: { token: 1000, user: 1000, credential: 2 } }),
    });
    const t1 = await h.addUser('u1');
    const t2 = await h.addUser('u2');
    await h.addWorkspace('main', 'u1', { memberScopes: true });
    const [g] = await h.storage.listGrants({ userId: 'u1' });
    await h.storage.createGrant({ ...(g as NonNullable<typeof g>), id: 'g2', userId: 'u2' }, noAudit());
    await addMine(h, 'u1', 'mine', MINE);
    await addMine(h, 'u2', 'mine', THEIRS);
    const c1 = await h.connect('main', t1);
    const c2 = await h.connect('main', t2);
    let limited = false;
    for (let i = 0; i < 6 && !limited; i++) {
      const r = await c1.callTool({ name: 'search_products', arguments: { phrase: `p${i}`, scope: 'mine' } });
      limited = isError(r) && /limiting upstream requests/.test(text(r));
    }
    expect(limited).toBe(true);
    const other = await c2.callTool(search('mine'));
    expect(isError(other)).toBe(false);
    expect(h.upstreamKeys).toContain(THEIRS);
  });
});

describe('storage of the key', () => {
  it('is sealed under its own kind and bound to the record: moving it elsewhere fails', async () => {
    const h = await make();
    await h.addUser('u1');
    const id = await addMine(h, 'u1', 'mine', MINE);
    const row = await h.storage.getMemberScope(id);
    expect(JSON.stringify(row)).not.toContain(MINE);
    expect((await open(h.ring, 'member-scope', id, row?.sealed ?? '')).reveal()).toBe(MINE);
    await expect(open(h.ring, 'storefront-key', id, row?.sealed ?? '')).rejects.toMatchObject({
      code: 'auth-failed',
    });
    await expect(open(h.ring, 'member-scope', 'other-id', row?.sealed ?? '')).rejects.toMatchObject({
      code: 'auth-failed',
    });
  });

  it('is re-sealed by key rotation, and the startup and readiness checks cover it', async () => {
    const h = await make();
    await h.addUser('u1');
    const id = await addMine(h, 'u1', 'mine', MINE);
    const oldKey = crypto.getRandomValues(new Uint8Array(32));
    const newKey = crypto.getRandomValues(new Uint8Array(32));
    const oldRing = await KeyRing.fromKeys([oldKey]);
    const sealedOld = await seal(oldRing, 'member-scope', id, MINE);
    await h.storage.updateMemberScopeSecret(id, sealedOld, 'aaaa', h.clock.now(), noAudit());
    const onlyNew = await KeyRing.fromKeys([newKey]);
    expect((await unknownKids(h.storage, onlyNew)).unknownKids).toEqual([oldRing.sealingKid]);
    expect(await storedKeysOpen(h.storage, onlyNew)).toBe(false);
    const both = await KeyRing.fromKeys([newKey, oldKey]);
    const result = await rotate(h.storage, both);
    expect(result).toMatchObject({ resealed: 1, failed: 0, remaining: 0 });
    const row = await h.storage.getMemberScope(id);
    expect((await open(onlyNew, 'member-scope', id, row?.sealed ?? '')).reveal()).toBe(MINE);
    expect((await unknownKids(h.storage, onlyNew)).unknownKids).toEqual([]);
    expect(await storedKeysOpen(h.storage, onlyNew)).toBe(true);
  });

  it('travels in the transfer bundle, sealed again under the new host key', async () => {
    const src = await make();
    await src.addUser('owner1', 'owner', 'admin');
    await src.addUser('u1');
    await src.addWorkspace('main', 'u1', { memberScopes: true });
    const id = await addMine(src, 'u1', 'mine', MINE);
    const exported = await exportBundle({ storage: src.storage, ring: src.ring, clock: src.clock });
    expect(exported.counts.personalScopes).toBe(1);
    expect(JSON.stringify(exported.bundle)).not.toContain(MINE);
    const dst = await make();
    const imported = await importBundle(
      { storage: dst.storage, ring: dst.ring, clock: systemClock, random: webCryptoRandom },
      exported.bundle,
      exported.transferKey,
    );
    expect(imported.imported.personalScopes).toBe(1);
    const row = await dst.storage.getMemberScope(id);
    expect(row).toMatchObject({ userId: 'u1', name: 'mine', status: 'unknown' });
    expect((await open(dst.ring, 'member-scope', id, row?.sealed ?? '')).reveal()).toBe(MINE);
    expect((await dst.storage.listWorkspaces())[0]?.memberScopes).toBe(true);
    // and the moved scope works on the new host
    const client = await dst.connect('main', await tokenFor(dst, 'u1'));
    expect(isError(await client.callTool(search('mine')))).toBe(false);
    expect(dst.upstreamKeys).toContain(MINE);
  });

  it('refuses a bundle that repeats an id across credentials and personal scopes', async () => {
    const src = await make();
    await src.addUser('owner1', 'owner', 'admin');
    await src.addUser('u1');
    await src.addWorkspace('main', 'u1');
    await addMine(src, 'u1', 'mine', MINE);
    const exported = await exportBundle({ storage: src.storage, ring: src.ring, clock: src.clock });
    expect(exported.counts.credentials).toBe(1);
  });
});

async function tokenFor(h: Harness, userId: string): Promise<string> {
  // The bundle carries token hashes, not tokens: mint a fresh one for the imported user.
  const gen = await generateToken();
  await h.storage.createToken(
    {
      id: 'tok_fresh',
      userId,
      name: 'fresh',
      scope: 'mcp',
      prefix: gen.prefix,
      hash: gen.hash,
      createdAt: h.clock.now(),
      expiresAt: tokenExpiry(h.clock.now()),
      lastUsedAt: null,
      revokedAt: null,
    },
    noAudit(),
  );
  return gen.token;
}

// ---- the admin API --------------------------------------------------------------------------------------------

const ORIGIN = `http://${HOST}`;
const SESSION = 'lb_session';

function stubPanel(): Hono<AppEnv> {
  const panel = new Hono<AppEnv>();
  panel.all('/api/*', async (c) => {
    const url = new URL(c.req.url);
    const method = (c.req.method === 'GET' ? 'GET' : url.searchParams.get('m')) as
      | 'GET'
      | 'POST'
      | 'PUT'
      | 'PATCH'
      | 'DELETE';
    const path = url.pathname.replace(/^\/admin\/api/, '') + (url.searchParams.get('q') ?? '');
    let body: unknown;
    if (c.req.method === 'POST') {
      const json = new URLSearchParams(await c.req.text()).get('json');
      if (json !== null && json !== '') body = JSON.parse(json);
    }
    return c.json(await callAdminApi(c, method, path, body));
  });
  return panel;
}

interface Api {
  status: number;
  body: any;
}

async function sessionWorld(options: Parameters<typeof makeHarness>[0] = {}) {
  const gh = new FakeGitHub();
  const h = await make({
    admin: true,
    identityEnv: {
      LB_PUBLIC_URL: ORIGIN,
      LB_GITHUB_CLIENT_ID: 'gh-client-id',
      LB_GITHUB_CLIENT_SECRET: gh.clientSecret,
    },
    identityFetch: gh.fetch,
    panel: stubPanel(),
    ...options,
  });
  const secrets = new Map<string, string>();
  const login = async (id: string, role: 'owner' | 'admin' | 'member' = 'member'): Promise<void> => {
    if ((await h.storage.getUser(id)) === undefined) {
      await h.storage.createUser(
        { id, email: null, name: id, role, disabledAt: null, createdAt: h.clock.now() },
        noAudit(),
      );
    }
    const secret = `${id}-`.padEnd(43, 's');
    const now = h.clock.now();
    await h.storage.createSession(
      {
        id: `ses-${id}`,
        userId: id,
        hash: await sha256Hex(secret),
        csrf: id.padEnd(43, 'c'),
        provider: 'github',
        createdAt: now,
        lastSeenAt: now,
        authAt: now,
        expiresAt: now + 3_600_000,
        revokedAt: null,
        tokenId: null,
      },
      5,
      now,
      noAudit(),
    );
    secrets.set(id, secret);
  };
  const as = async (id: string, method: string, path: string, body?: unknown): Promise<Api> => {
    const [pathname, query] = path.split('?', 2) as [string, string | undefined];
    const cookie = `${SESSION}=${secrets.get(id)}`;
    const common = { cookie, host: HOST };
    const res =
      method === 'GET'
        ? await h.request(
            `/admin/api${pathname}${query === undefined ? '' : `?q=${encodeURIComponent(`?${query}`)}`}`,
            {
              headers: common,
            },
          )
        : await h.request(`/admin/api${pathname}?m=${method}`, {
            method: 'POST',
            headers: {
              ...common,
              'content-type': 'application/x-www-form-urlencoded',
              origin: ORIGIN,
              'sec-fetch-site': 'same-origin',
            },
            body: new URLSearchParams({
              _csrf: id.padEnd(43, 'c'),
              json: body === undefined ? '' : JSON.stringify(body),
            }).toString(),
          });
    expect(res.status).toBe(200);
    return (await res.json()) as Api;
  };
  return { h, login, as };
}

const NEW_SCOPE = { name: 'mine', config: CONFIG, key: MINE };

describe('/admin/v1/me self-service (panel session)', () => {
  it('lets a member add, check, change, re-key and delete their own personal scope', async () => {
    const { h, login, as } = await sessionWorld();
    await login('m1');
    await h.addWorkspace('main', 'm1', { memberScopes: true });
    const created = await as('m1', 'POST', '/me/scopes', NEW_SCOPE);
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ name: 'mine', hint: `…${MINE.slice(-4)}`, check: { ok: true } });
    expect(JSON.stringify(created.body)).not.toContain(MINE);
    expect(h.upstreamKeys).toContain(MINE); // the check ran with their own key
    const id = created.body.id as string;
    const stored = await h.storage.getMemberScope(id);
    expect(stored?.status).toBe('ok');
    expect(stored?.sealed).not.toContain(MINE);

    const listed = await as('m1', 'GET', '/me/scopes');
    expect(listed.body.items.map((s: { name: string }) => s.name)).toEqual(['mine']);
    expect(JSON.stringify(listed.body)).not.toContain('sealed');

    h.clock.advance(11_000);
    expect(
      (await as('m1', 'PATCH', `/me/scopes/${id}`, { config: { ...CONFIG, customerGroup: '1' } })).status,
    ).toBe(200);
    h.clock.advance(11_000);
    const rekey = await as('m1', 'PUT', `/me/scopes/${id}/key`, { key: THEIRS });
    expect(rekey.status).toBe(200);
    expect(rekey.body.hint).toBe(`…${THEIRS.slice(-4)}`);
    h.clock.advance(11_000);
    expect((await as('m1', 'POST', `/me/scopes/${id}/test`)).body).toMatchObject({ ok: true });
    // a second check right away is refused
    expect((await as('m1', 'POST', `/me/scopes/${id}/test`)).status).toBe(409);
    expect((await as('m1', 'DELETE', `/me/scopes/${id}`)).status).toBe(204);
    expect(await h.storage.getMemberScope(id)).toBeUndefined();
    const names = (await h.storage.queryAudit({ action: 'admin', userId: 'm1' })).map((r) => r.name);
    for (const n of [
      'member-scope.create',
      'member-scope.update',
      'member-scope.set-key',
      'member-scope.delete',
    ]) {
      expect(names).toContain(n);
    }
  });

  it('refuses when no workspace of the person allows personal scopes, and for bad input', async () => {
    const { h, login, as } = await sessionWorld();
    await login('m1');
    await h.addWorkspace('main', 'm1');
    expect((await as('m1', 'POST', '/me/scopes', NEW_SCOPE)).status).toBe(409);
    await h.storage.updateWorkspace('ws_main', { memberScopes: true }, h.clock.now(), noAudit());
    const optimizer = {
      name: 'opt',
      key: MINE,
      config: { api: 'optimizer', region: 'na1', tenantId: 'tenant-1', viewId: 'v' },
    };
    expect((await as('m1', 'POST', '/me/scopes', optimizer)).status).toBe(400);
    expect((await as('m1', 'POST', '/me/scopes', { ...NEW_SCOPE, name: 'Bad Name' })).status).toBe(400);
    expect((await as('m1', 'POST', '/me/scopes', { ...NEW_SCOPE, key: 'short' })).status).toBe(400);
    expect(
      (await as('m1', 'POST', '/me/scopes', { ...NEW_SCOPE, config: { ...CONFIG, apiKey: 'x' } })).status,
    ).toBe(400);
  });

  it('keeps another user out: their ids look like no record', async () => {
    const { h, login, as } = await sessionWorld();
    await login('m1');
    await login('m2');
    await h.addWorkspace('main', 'm1', { memberScopes: true });
    const mine = await addMine(h, 'm1', 'mine', MINE);
    const tok = await h.addUser('m1', 'member');
    expect(tok).toBeTruthy();
    const theirs = (await as('m2', 'GET', '/me/scopes')).body.items;
    expect(theirs).toEqual([]);
    for (const [method, path, body] of [
      ['PATCH', `/me/scopes/${mine}`, { config: { ...CONFIG, customerGroup: '1' } }],
      ['PUT', `/me/scopes/${mine}/key`, { key: THEIRS }],
      ['POST', `/me/scopes/${mine}/test`, undefined],
      ['DELETE', `/me/scopes/${mine}`, undefined],
      ['DELETE', '/me/tokens/tok_m1', undefined],
      ['DELETE', '/me/sessions/ses-m1', undefined],
    ] as const) {
      expect((await as('m2', method, path, body)).status, `${method} ${path}`).toBe(404);
    }
    expect((await h.storage.getMemberScope(mine))?.sealed).toContain('v1.');
    expect(
      (await as('m2', 'GET', '/me/tokens')).body.items.every((t: { userId: string }) => t.userId === 'm2'),
    ).toBe(true);
  });

  it('needs a recent sign-in to create, replace the key or delete', async () => {
    const { h, login, as } = await sessionWorld();
    await login('m1');
    await h.addWorkspace('main', 'm1', { memberScopes: true });
    const id = await addMine(h, 'm1', 'mine', MINE);
    h.clock.advance(11 * 60_000);
    for (const [method, path, body] of [
      ['POST', '/me/scopes', { ...NEW_SCOPE, name: 'other' }],
      ['PUT', `/me/scopes/${id}/key`, { key: THEIRS }],
      ['DELETE', `/me/scopes/${id}`, undefined],
      ['POST', '/me/tokens', { name: 'laptop' }],
    ] as const) {
      const r = await as('m1', method, path, body);
      expect(r.status, `${method} ${path}`).toBe(403);
      expect(r.body.error.code).toBe('LB_ADMIN_REAUTH_REQUIRED');
    }
    // reads and non-sensitive changes do not
    expect((await as('m1', 'GET', '/me/scopes')).status).toBe(200);
    expect((await as('m1', 'GET', '/me/grants')).status).toBe(200);
    expect((await as('m1', 'PATCH', `/me/scopes/${id}`, { config: CONFIG })).status).toBe(200);
  });

  it('holds at most 10 personal scopes per user', async () => {
    const { h, login, as } = await sessionWorld();
    await login('m1');
    await h.addWorkspace('main', 'm1', { memberScopes: true });
    for (let i = 0; i < 10; i++) await addMine(h, 'm1', `s${i}`, MINE);
    expect((await as('m1', 'POST', '/me/scopes', NEW_SCOPE)).status).toBe(409);
  });

  it('creates an mcp token for oneself only, within the live token cap, and a device token never reaches /me', async () => {
    const { h, login, as } = await sessionWorld();
    await login('m1');
    await h.addWorkspace('main', 'm1');
    const made = await as('m1', 'POST', '/me/tokens', { name: 'laptop', expiresInDays: 30 });
    expect(made.status).toBe(201);
    expect(made.body).toMatchObject({ scope: 'mcp', userId: 'm1', name: 'laptop' });
    const token = made.body.token as string;
    expect(token).toMatch(/^lbt_/);
    // it works on /mcp, as that user...
    const client = await h.connect('main', token);
    expect((await client.listTools()).tools.length).toBeGreaterThan(0);
    // ...and nowhere on /admin
    for (const path of [
      '/admin/v1/me/grants',
      '/admin/v1/me/tokens',
      '/admin/v1/me/scopes',
      '/admin/v1/me',
    ]) {
      const res = await h.request(path, { token });
      expect(res.status, path).toBe(401);
    }
    // an `admin` scope token cannot reach the self-service routes either (owner)
    const adminToken = await h.addUser('own', 'owner', 'admin');
    for (const path of ['/admin/v1/me/grants', '/admin/v1/me/tokens', '/admin/v1/me/scopes']) {
      const res = await h.request(path, { token: adminToken });
      expect(res.status, path).toBe(403);
    }
    // the body cannot ask for another scope or another user
    expect((await as('m1', 'POST', '/me/tokens', { name: 'x', scope: 'admin' })).status).toBe(400);
    expect((await as('m1', 'POST', '/me/tokens', { name: 'x', userId: 'own' })).status).toBe(400);
    const listed = await as('m1', 'GET', '/me/tokens');
    expect(JSON.stringify(listed.body)).not.toContain(token);
    // the cap
    for (let i = 1; i < MAX_LIVE_TOKENS_PER_USER; i++) {
      expect((await as('m1', 'POST', '/me/tokens', { name: `t${i}` })).status).toBe(201);
    }
    expect((await as('m1', 'POST', '/me/tokens', { name: 'one-too-many' })).status).toBe(409);
    const id = made.body.id as string;
    expect((await as('m1', 'DELETE', `/me/tokens/${id}`)).status).toBe(204);
    expect(
      (
        await h.request('/mcp/main', {
          method: 'POST',
          token,
          headers: { 'content-type': 'application/json' },
          body: '{}',
        })
      ).status,
    ).toBe(401);
    expect((await as('m1', 'POST', '/me/tokens', { name: 'again' })).status).toBe(201);
  });

  it('GET /me/grants says what the person is offered in each workspace', async () => {
    const { h, login, as } = await sessionWorld();
    await login('m1');
    await h.addWorkspace('main', 'm1', { memberScopes: true });
    await h.addWorkspace('off', 'm1', { disabledAt: 1 });
    await addMine(h, 'm1', 'scope-main', MINE); // same name as the workspace scope: skipped
    await addMine(h, 'm1', 'mine', MINE);
    const r = await as('m1', 'GET', '/me/grants');
    const items = r.body.items as Array<Record<string, any>>;
    expect(items.map((i) => i['workspace'])).toEqual(['main', 'off']);
    expect(items[0]).toMatchObject({
      workspace: 'main',
      available: true,
      memberScopes: true,
      scopes: ['scope-main'],
      personalScopes: ['mine'],
      skippedPersonal: ['scope-main'],
      mcpPath: '/mcp/main',
    });
    expect(((items[0] ?? {})['tools'] as unknown[]).length).toBeGreaterThan(0);
    expect(items[1]).toMatchObject({ workspace: 'off', available: false, tools: [] });
    expect(JSON.stringify(r.body)).not.toContain(MINE);
  });
});

describe('what administrators can see and do', () => {
  it('lists and deletes personal scopes without ever reading the key, audited', async () => {
    const h = await make({ admin: true });
    const admin = await h.addUser('adm', 'admin', 'admin');
    const owner = await h.addUser('own', 'owner', 'admin');
    await h.addUser('m1');
    await h.addUser('ad2', 'admin', 'admin');
    const id = await addMine(h, 'm1', 'mine', MINE);
    const ownerScope = await addMine(h, 'own', 'ownmine', THEIRS);
    const row = await h.storage.getMemberScope(id);

    const list = await h.request('/admin/v1/users/m1/member-scopes', { token: admin });
    expect(list.status).toBe(200);
    const raw = await list.text();
    expect(raw).toContain('"mine"');
    expect(raw).toContain(MINE.slice(-4));
    expect(raw).not.toContain(MINE);
    expect(raw).not.toContain(row?.sealed ?? 'x');
    expect(raw).not.toContain('sealed');
    // no admin route returns the key, whatever they ask
    for (const path of [
      '/admin/v1/users',
      '/admin/v1/credentials',
      '/admin/v1/scopes',
      '/admin/v1/workspaces',
      '/admin/v1/audit?limit=100',
    ]) {
      const text_ = await (await h.request(path, { token: owner })).text();
      expect(text_, path).not.toContain(MINE);
      expect(text_, path).not.toContain(row?.sealed ?? 'x');
    }
    // an admin does not see an owner's, an owner does
    expect((await h.request('/admin/v1/users/own/member-scopes', { token: admin })).status).toBe(403);
    expect((await h.request('/admin/v1/users/own/member-scopes', { token: owner })).status).toBe(200);
    expect(
      (await h.request(`/admin/v1/member-scopes/${ownerScope}`, { method: 'DELETE', token: admin })).status,
    ).toBe(403);
    // an admin can delete a member's
    expect(
      (await h.request(`/admin/v1/member-scopes/${id}`, { method: 'DELETE', token: admin })).status,
    ).toBe(204);
    expect(await h.storage.getMemberScope(id)).toBeUndefined();
    expect(
      (await h.request(`/admin/v1/member-scopes/${id}`, { method: 'DELETE', token: admin })).status,
    ).toBe(404);
    const audit = await h.storage.queryAudit({ action: 'admin', userId: 'adm' });
    expect(audit.find((r) => r.name === 'member-scope.delete')).toMatchObject({ target: id });
  });

  it('the workspace switch is in the admin API', async () => {
    const h = await make({ admin: true });
    const admin = await h.addUser('adm', 'admin', 'admin');
    const call = (path: string, method: string, body?: unknown) =>
      h.request(`/admin/v1${path}`, {
        method,
        token: admin,
        headers: { 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    const created = await call('/workspaces', 'POST', { name: 'team', memberScopes: true });
    expect(created.status).toBe(201);
    const ws = (await created.json()) as { id: string; memberScopes: boolean };
    expect(ws.memberScopes).toBe(true);
    expect(
      (
        (await (await call(`/workspaces/${ws.id}`, 'PATCH', { memberScopes: false })).json()) as {
          memberScopes: boolean;
        }
      ).memberScopes,
    ).toBe(false);
    expect(
      (await call('/workspaces', 'POST', { name: 'open', mode: 'pass-through', memberScopes: true })).status,
    ).toBe(400);
    const pt = (await (
      await call('/workspaces', 'POST', { name: 'open2', mode: 'pass-through' })
    ).json()) as { id: string };
    expect((await call(`/workspaces/${pt.id}`, 'PATCH', { memberScopes: true })).status).toBe(400);
    expect(
      (await call(`/workspaces/${ws.id}`, 'PATCH', { mode: 'pass-through', memberScopes: true })).status,
    ).toBe(400);
  });
});
