// SPDX-License-Identifier: Apache-2.0
// Review and audit findings of the admin API (phase 3 hardening): token scopes, the atomic last-owner guard, scope
// and credential rules, audit completeness, token prefix collisions. Each test names the finding it pins.
import { KeyRing } from '@livesearch-bridge/auth';
import { CORE_TOOLS, type Random, silentLogger, systemClock } from '@livesearch-bridge/core';
import { createSqlStorage } from '@livesearch-bridge/storage';
import { openSqlite } from '@livesearch-bridge/storage-sqlite';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type AppEnv, adminRoutes } from '../src/index.ts';
import {
  FAKE_API_KEY,
  FAKE_ENVIRONMENT_ID,
  FAKE_STORE,
  type Harness,
  makeHarness,
  noAudit,
} from './harness.ts';

let h: Harness;
let owner: string;
beforeEach(async () => {
  h = await makeHarness({ admin: true });
  owner = await h.addUser('own1', 'owner', 'admin');
});
afterEach(() => h.close());

const call = (token: string, method: string, path: string, body?: unknown) =>
  h.request(`/admin/v1${path}`, {
    method,
    token,
    ...(body === undefined
      ? {}
      : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  });
// biome-ignore lint/suspicious/noExplicitAny: a test helper reading JSON bodies
const json = async (res: Response): Promise<any> => JSON.parse(await res.text());
const SCOPE = {
  api: 'catalog-service',
  environment: 'production',
  environmentId: FAKE_ENVIRONMENT_ID,
  ...FAKE_STORE,
};

describe('finding: last-owner guard is atomic', () => {
  // The loser is either refused by the guard (409) or, when the winner's demotion already took hold, no longer holds an
  // admin token (401). Either way exactly one change lands and an owner remains.
  const oneWins = (statuses: number[]): void => {
    expect(statuses.filter((s) => s < 300)).toHaveLength(1);
    expect(statuses.filter((s) => s === 409 || s === 401)).toHaveLength(1);
  };

  it('two owners demoting each other at once: exactly one succeeds, one owner remains', async () => {
    const second = await h.addUser('own2', 'owner', 'admin');
    const results = await Promise.all([
      call(owner, 'PATCH', '/users/own2', { role: 'member' }),
      call(second, 'PATCH', '/users/own1', { role: 'member' }),
    ]);
    oneWins(results.map((r) => r.status));
    expect(await h.storage.countOwners()).toBe(1);
  });

  it('two owners disabling or deleting each other at once also leave one', async () => {
    const second = await h.addUser('own2', 'owner', 'admin');
    const results = await Promise.all([
      call(owner, 'PATCH', '/users/own2', { disabled: true }),
      call(second, 'DELETE', '/users/own1'),
    ]);
    oneWins(results.map((r) => r.status));
    expect(await h.storage.countOwners()).toBe(1);
  });

  it('the guard itself answers 409 for the last owner', async () => {
    expect((await call(owner, 'PATCH', '/users/own1', { role: 'admin' })).status).toBe(409);
    expect((await call(owner, 'DELETE', '/users/own1')).status).toBe(409);
    expect((await h.storage.getUser('own1'))?.role).toBe('owner');
  });
});

describe('finding: admin tokens only for owners and admins, members get none', () => {
  it('creates an mcp token by default, an admin token for an admin, refuses it for a member', async () => {
    await h.addUser('mem1', 'member');
    const mcp = await json(await call(owner, 'POST', '/users/mem1/tokens', { name: 'laptop' }));
    expect(mcp.scope).toBe('mcp');
    const refused = await call(owner, 'POST', '/users/mem1/tokens', { name: 'x', scope: 'admin' });
    expect(refused.status).toBe(400);
    const adm = await json(await call(owner, 'POST', '/users/own1/tokens', { name: 'cli', scope: 'admin' }));
    expect(adm.scope).toBe('admin');
    expect((await call(owner, 'POST', '/users/own1/tokens', { name: 'x', scope: 'root' })).status).toBe(400);
    const list = await json(await call(owner, 'GET', '/users/own1/tokens'));
    expect(list.items.map((t: { scope: string }) => t.scope)).toContain('admin');
  });

  it('a member token does nothing on the API: no listing, no self-minting', async () => {
    const mem = await h.addUser('mem1', 'member');
    for (const path of ['/users/mem1/tokens', '/me']) {
      expect((await call(mem, 'GET', path)).status).toBe(401);
    }
    expect((await call(mem, 'POST', '/users/mem1/tokens', { name: 'x' })).status).toBe(401);
    expect((await h.storage.listTokens('mem1')).length).toBe(1);
  });

  it('an admin token does not open /mcp', async () => {
    await h.addWorkspace('main', 'own1');
    const res = await h.request('/mcp/main', {
      method: 'POST',
      token: owner,
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: '{}',
    });
    expect(res.status).toBe(401);
  });

  it('GET /me shows the scope of the calling token', async () => {
    expect((await json(await call(owner, 'GET', '/me'))).token.scope).toBe('admin');
  });
});

describe('finding: stored Commerce scopes reference a credential', () => {
  it('refuses a missing credential on create and on update; an optimizer scope needs none', async () => {
    const noCred = await call(owner, 'POST', '/scopes', { name: 'keyless', config: SCOPE });
    expect(noCred.status).toBe(400);
    expect((await json(noCred)).error.message).toMatch(/needs a credential/);
    expect(
      (await call(owner, 'POST', '/scopes', { name: 'keyless', config: SCOPE, credentialId: null })).status,
    ).toBe(400);
    const cred = await json(await call(owner, 'POST', '/credentials', { name: 'k1', key: FAKE_API_KEY }));
    const made = await call(owner, 'POST', '/scopes', {
      name: 'with-key',
      config: SCOPE,
      credentialId: cred.id,
    });
    expect(made.status).toBe(201);
    const id = (await json(made)).id;
    expect((await call(owner, 'PATCH', `/scopes/${id}`, { credentialId: null })).status).toBe(400);
    expect((await h.storage.getScope(id))?.credentialId).toBe(cred.id);
    const optimizer = {
      api: 'optimizer',
      environment: 'production',
      region: 'na1',
      tenantId: 'tenant-one',
      viewId: 'view1',
    };
    expect((await call(owner, 'POST', '/scopes', { name: 'opt', config: optimizer })).status).toBe(201);
  });
});

describe('finding: deleting a scope clears the default scope that named it', () => {
  it('through the API', async () => {
    const cred = await json(await call(owner, 'POST', '/credentials', { name: 'k1', key: FAKE_API_KEY }));
    const scope = await json(
      await call(owner, 'POST', '/scopes', { name: 'main-s', config: SCOPE, credentialId: cred.id }),
    );
    const ws = await json(
      await call(owner, 'POST', '/workspaces', { name: 'team', scopes: ['main-s'], defaultScope: 'main-s' }),
    );
    expect(ws.defaultScope).toBe('main-s');
    expect((await call(owner, 'DELETE', `/scopes/${scope.id}`)).status).toBe(204);
    const after = await json(await call(owner, 'GET', `/workspaces/${ws.id}`));
    expect(after.defaultScope).toBeNull();
    expect(after.scopes).toEqual([]);
  });
});

describe('finding: audit completeness of credential checks', () => {
  it('writes credential.status with a status change and credential.test with its result, one row each', async () => {
    const cred = await json(
      await call(owner, 'POST', '/credentials', {
        name: 'k1',
        key: FAKE_API_KEY,
        probe: { config: SCOPE },
      }),
    );
    expect(cred.check.ok).toBe(true);
    const rows = () => h.storage.queryAudit({ action: 'admin', limit: 100 });
    expect((await rows()).filter((r) => r.name === 'credential.status' && r.target === cred.id)).toHaveLength(
      1,
    );
    expect((await call(owner, 'POST', `/credentials/${cred.id}/test`, { config: SCOPE })).status).toBe(200);
    const test = (await rows()).filter((r) => r.name === 'credential.test' && r.target === cred.id);
    expect(test).toHaveLength(1);
    expect(test[0]).toMatchObject({ outcome: 'ok', upstreamRequests: 1, argNames: [] });
    // the create row itself is before its status row (ids grow), and the probe result is on the status row
    const create = (await rows()).find((r) => r.name === 'credential.create');
    const status = (await rows()).find((r) => r.name === 'credential.status');
    expect((create?.id ?? 0) < (status?.id ?? 0)).toBe(true);
  });

  it('a failed check is recorded with its code', async () => {
    h.setUpstreamKey(undefined);
    const cred = await json(
      await call(owner, 'POST', '/credentials', {
        name: 'bad',
        key: 'lb-test-key-wrong-0000',
        probe: { config: SCOPE },
      }),
    );
    expect(cred.check.ok).toBe(false);
    const row = (await h.storage.queryAudit({ action: 'admin' })).find((r) => r.name === 'credential.status');
    expect(row?.outcome).toBe(cred.check.code);
  });
});

describe('finding: audit field names are the ones the schema declares', () => {
  it('an unknown body field is refused (strict schema) and writes no audit row', async () => {
    const before = (await h.storage.queryAudit({ limit: 1000 })).length;
    const res = await call(owner, 'POST', '/users', { name: 'X', email: null, sneaky: 1, role: 'member' });
    expect(res.status).toBe(400);
    expect((await h.storage.queryAudit({ limit: 1000 })).length).toBe(before);
    expect((await call(owner, 'POST', '/users', { name: 'Fine', role: 'member' })).status).toBe(201);
    const row = (await h.storage.queryAudit({})).find((r) => r.name === 'user.create');
    expect([...(row?.argNames ?? [])].sort()).toEqual(['name', 'role']);
  });
});

describe('finding: token prefix collision', () => {
  it('draws a new token before giving up', async () => {
    const storage = createSqlStorage(openSqlite(':memory:'));
    await storage.migrate();
    const ring = await KeyRing.fromKeys([crypto.getRandomValues(new Uint8Array(32))]);
    await storage.createUser(
      { id: 'u1', email: null, name: 'U', role: 'owner', disabledAt: null, createdAt: 1 },
      noAudit(),
    );
    // The prefix of an existing token is what the first draw returns.
    await storage.createToken(
      {
        id: 'old',
        userId: 'u1',
        name: 'old',
        scope: 'mcp',
        prefix: 'aaaaaaaa',
        hash: 'h'.repeat(64),
        createdAt: 1,
        expiresAt: 9e15,
        lastUsedAt: null,
        revokedAt: null,
      },
      noAudit(),
    );
    let prefixDraws = 0;
    const random: Random = {
      bytes(n) {
        const out = crypto.getRandomValues(new Uint8Array(n));
        if (n === 8) out.fill(prefixDraws++ < 2 ? 0 : 1);
        return out;
      },
    };
    const routes = adminRoutes({
      storage,
      ring,
      fetch: () => Promise.reject(new Error('offline')),
      clock: systemClock,
      random,
      logger: silentLogger,
      tools: CORE_TOOLS,
    });
    const app = new Hono<AppEnv>();
    app.use('*', async (c, next) => {
      c.set('requestId', 'r');
      c.set('principal', {
        user: (await storage.getUser('u1')) as never,
        via: 'token',
        token: { id: 't', scope: 'admin' } as never,
        issuerTrusted: true,
      });
      await next();
    });
    app.route('/admin/v1', routes);
    const make = () =>
      app.fetch(
        new Request('http://x/admin/v1/users/u1/tokens', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'new' }),
        }),
      );
    const res = await make();
    expect(res.status).toBe(201);
    expect(((await res.json()) as { prefix: string }).prefix).toBe('bbbbbbbb');
    // Persistent collisions end in a conflict, not a 500.
    prefixDraws = -100;
    expect((await make()).status).toBe(409);
    await storage.close();
  });
});
