// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FAKE_API_KEY, type Harness, harness, SCOPE_CONFIG } from './admin/harness.ts';

let h: Harness;
beforeEach(async () => {
  h = await harness();
});
afterEach(async () => {
  await h.close();
});

describe('admin API: access and errors', () => {
  it('answers 401 without a principal and 404 JSON for unknown endpoints', async () => {
    expect((await h.api(undefined, 'GET', '/users')).status).toBe(401);
    const r = await h.api('owner', 'GET', '/nope');
    expect(r.status).toBe(404);
    expect(r.body.error.code).toBe('LB_NOT_FOUND');
  });

  it('GET /me describes the caller', async () => {
    const r = await h.api('member', 'GET', '/me');
    expect(r.status).toBe(200);
    expect(r.body.user.role).toBe('member');
    expect(r.body.workspaces).toEqual([]);
  });

  it('members manage nothing through the API, not even their own tokens (an admin does it for them)', async () => {
    for (const path of ['/users', '/credentials', '/scopes', '/workspaces', '/grants', '/audit']) {
      expect((await h.api('member', 'GET', path)).status, path).toBe(403);
    }
    expect((await h.api('member', 'POST', '/users', { name: 'x' })).status).toBe(403);
    expect((await h.api('member', 'GET', `/users/${h.users.member2.id}`)).status).toBe(403);
    expect((await h.api('member', 'GET', `/users/${h.users.member2.id}/tokens`)).status).toBe(403);
    expect((await h.api('member', 'GET', '/users/does-not-exist/tokens')).status).toBe(403);
    // Not even their own tokens: no listing, no minting, no revoking (ADR-0014).
    for (const [method, path, body] of [
      ['GET', `/users/${h.users.member.id}/tokens`, undefined],
      ['POST', `/users/${h.users.member.id}/tokens`, { name: 'laptop' }],
      ['POST', `/users/${h.users.member.id}/tokens/revoke-all`, undefined],
      ['GET', `/users/${h.users.member.id}`, undefined],
    ] as const) {
      expect((await h.api('member', method, path, body)).status, `${method} ${path}`).toBe(403);
    }
    expect(await h.storage.listTokens(h.users.member.id)).toEqual([]);
    // An admin mints a token for the member, and revokes it.
    const minted = await h.api('admin', 'POST', `/users/${h.users.member.id}/tokens`, { name: 'laptop' });
    expect(minted.status).toBe(201);
    expect(minted.body.scope).toBe('mcp');
    expect((await h.api('member', 'DELETE', `/tokens/${minted.body.id}`)).status).toBe(403);
    expect((await h.api('admin', 'DELETE', `/tokens/${minted.body.id}`)).status).toBe(204);
  });

  it("a member cannot revoke someone else's token", async () => {
    const t = await h.api('admin', 'POST', `/users/${h.users.member2.id}/tokens`, { name: 'x' });
    expect((await h.api('member', 'DELETE', `/tokens/${t.body.id}`)).status).toBe(403);
    expect((await h.api('member', 'DELETE', '/tokens/nope')).status).toBe(403);
    expect((await h.api('admin', 'DELETE', '/tokens/nope')).status).toBe(404);
    expect((await h.api('admin', 'DELETE', `/tokens/${t.body.id}`)).status).toBe(204);
  });

  it('admins manage members and their tokens, owners manage admins and owners', async () => {
    expect((await h.api('admin', 'POST', '/users', { name: 'New', role: 'member' })).status).toBe(201);
    expect((await h.api('admin', 'POST', '/users', { name: 'Adm', role: 'admin' })).status).toBe(403);
    expect((await h.api('admin', 'POST', '/users', { name: 'Own', role: 'owner' })).status).toBe(403);
    expect((await h.api('owner', 'POST', '/users', { name: 'Adm2', role: 'admin' })).status).toBe(201);
    // admin vs owner and admin records
    expect((await h.api('admin', 'PATCH', `/users/${h.users.owner.id}`, { name: 'Boss' })).status).toBe(403);
    expect((await h.api('admin', 'DELETE', `/users/${h.users.owner.id}`)).status).toBe(403);
    expect((await h.api('admin', 'PATCH', `/users/${h.users.member.id}`, { role: 'admin' })).status).toBe(
      403,
    );
    expect((await h.api('admin', 'POST', `/users/${h.users.owner.id}/tokens`, { name: 't' })).status).toBe(
      403,
    );
    expect((await h.api('admin', 'POST', `/users/${h.users.member.id}/tokens`, { name: 't' })).status).toBe(
      201,
    );
    expect((await h.api('owner', 'POST', `/users/${h.users.admin.id}/tokens`, { name: 't' })).status).toBe(
      201,
    );
    expect(
      (await h.api('admin', 'PATCH', `/users/${h.users.member.id}`, { name: 'Renamed', disabled: true })).body
        .disabled,
    ).toBe(true);
  });

  it('protects the last enabled owner', async () => {
    const o = h.users.owner.id;
    for (const [method, body] of [
      ['PATCH', { role: 'admin' }],
      ['PATCH', { disabled: true }],
      ['DELETE', undefined],
    ] as const) {
      const r = await h.api('owner', method, `/users/${o}`, body);
      expect(r.status, method).toBe(409);
      expect(r.body.error.code).toBe('LB_ADMIN_CONFLICT');
    }
    // with a second owner, the first may step down; then the second is protected
    const second = await h.api('owner', 'POST', '/users', { name: 'Two', role: 'owner' });
    expect((await h.api('owner', 'PATCH', `/users/${o}`, { role: 'admin' })).status).toBe(200);
    expect((await h.api('owner', 'PATCH', `/users/${second.body.id}`, { disabled: true })).status).toBe(403);
  });

  it('answers 409 for a duplicate email and 404 for unknown ids', async () => {
    expect(
      (await h.api('owner', 'POST', '/users', { name: 'Dup', email: 'MEMBER@example.com' })).status,
    ).toBe(409);
    expect((await h.api('owner', 'GET', '/users/nope')).status).toBe(404);
    expect((await h.api('owner', 'GET', '/credentials/nope')).status).toBe(404);
    expect((await h.api('owner', 'DELETE', '/scopes/nope')).status).toBe(404);
    expect((await h.api('owner', 'GET', '/grants/nope')).status).toBe(404);
  });

  it('validates strictly and never echoes a submitted value', async () => {
    const secret = 'sk-very-secret-value-12345';
    const bad = await h.api('owner', 'POST', '/users', { name: 'x', hacker: secret });
    expect(bad.status).toBe(400);
    expect(bad.text).not.toContain(secret);
    expect(bad.body.error.message).toContain('unknown field');
    const badKey = await h.api('owner', 'POST', '/credentials', { name: 'a b', key: `${secret} with space` });
    expect(badKey.status).toBe(400);
    expect(badKey.text).not.toContain(secret);
    expect((await h.api('owner', 'POST', '/users', '{not json')).status).toBe(400);
    expect((await h.api('owner', 'POST', '/users', '[]')).status).toBe(400);
    expect((await h.api('owner', 'POST', '/users', { name: '' })).status).toBe(400);
    expect((await h.api('owner', 'POST', '/users', { name: 'a'.repeat(101) })).status).toBe(400);
  });
});

describe('admin API: tokens', () => {
  it('shows the token once and never a hash', async () => {
    const created = await h.api('owner', 'POST', `/users/${h.users.member.id}/tokens`, {
      name: 'ci',
      expiresInDays: 30,
    });
    expect(created.status).toBe(201);
    expect(created.body.token).toMatch(/^lbt_[a-z2-7]{8}_/);
    expect(created.body.hash).toBeUndefined();
    const list = await h.api('owner', 'GET', `/users/${h.users.member.id}/tokens`);
    expect(list.text).not.toContain(created.body.token);
    expect(list.text).not.toContain('hash');
    expect(list.body.items[0].prefix).toBe(created.body.prefix);
    expect((await h.api('owner', 'DELETE', `/tokens/${created.body.id}`)).status).toBe(204);
    expect(
      (await h.api('owner', 'GET', `/users/${h.users.member.id}/tokens`)).body.items[0].revokedAt,
    ).not.toBeNull();
    expect(
      (await h.api('owner', 'POST', `/users/${h.users.member.id}/tokens`, { name: 'x', expiresInDays: 400 }))
        .status,
    ).toBe(400);
  });

  it('allows at most 20 live tokens and none for a disabled user', async () => {
    for (let i = 0; i < 20; i++) {
      expect(
        (await h.api('owner', 'POST', `/users/${h.users.member.id}/tokens`, { name: `t${i}` })).status,
      ).toBe(201);
    }
    expect(
      (await h.api('owner', 'POST', `/users/${h.users.member.id}/tokens`, { name: 'one more' })).status,
    ).toBe(409);
    await h.api('owner', 'PATCH', `/users/${h.users.member2.id}`, { disabled: true });
    expect((await h.api('owner', 'POST', `/users/${h.users.member2.id}/tokens`, { name: 'x' })).status).toBe(
      409,
    );
  });
});

describe('admin API: credentials and validation', () => {
  const create = (name = 'main', key = FAKE_API_KEY, probe?: unknown) =>
    h.api('admin', 'POST', '/credentials', { name, key, ...(probe === undefined ? {} : { probe }) });

  it('seals the key, never returns it, and leaves it unchecked without a scope', async () => {
    const r = await create();
    expect(r.status).toBe(201);
    expect(r.text).not.toContain(FAKE_API_KEY);
    expect(r.text).not.toContain('sealed');
    expect(r.body).toMatchObject({ name: 'main', status: 'unknown', check: null });
    expect(r.body.hint).toBe(`…${FAKE_API_KEY.slice(-4)}`);
    const stored = await h.storage.getCredential(r.body.id);
    expect(stored?.sealed).toMatch(/^v1\.[0-9a-f]{8}\./);
    expect(stored?.sealed).not.toContain(FAKE_API_KEY);
    const list = await h.api('admin', 'GET', '/credentials');
    expect(list.text).not.toContain(FAKE_API_KEY);
    expect(list.text).not.toContain('sealed');
    expect((await create()).status).toBe(409);
  });

  it('checks on save against an inline scope and stores status and time', async () => {
    const r = await create('main', FAKE_API_KEY, { config: SCOPE_CONFIG });
    expect(r.body.check).toMatchObject({ ok: true, status: 'ok', code: null });
    expect(r.body.status).toBe('ok');
    expect(r.body.checkedAt).toBeTypeOf('number');
    expect(h.fake.requests).toHaveLength(1);
    expect(h.fake.requests[0]?.headers['x-api-key']).toBe(FAKE_API_KEY);
    expect(r.text).not.toContain(FAKE_API_KEY);
  });

  it('explains a revoked or wrong key (403) without echoing it', async () => {
    const wrong = 'lb-test-WRONG-key-9999';
    const r = await create('main', wrong, { config: SCOPE_CONFIG });
    expect(r.status).toBe(201);
    expect(r.body.status).toBe('failed');
    expect(r.body.check).toMatchObject({ ok: false, code: 'LB_UPSTREAM_FORBIDDEN' });
    expect(r.body.check.message).toMatch(/revoked|mistyped/);
    expect(r.text).not.toContain(wrong);
    expect(r.text).not.toContain('Forbidden');
  });

  it('explains a wrong environment id (401)', async () => {
    const r = await create('main', FAKE_API_KEY, {
      config: { ...SCOPE_CONFIG, environmentId: 'wrong-env-0000' },
    });
    expect(r.body.check).toMatchObject({ ok: false, status: 'failed', code: 'LB_UPSTREAM_AUTH' });
    expect(r.body.check.message).toMatch(/environment id/);
    expect(r.body.statusCode).toBe('LB_UPSTREAM_AUTH');
  });

  it('keeps an unreachable Live Search inconclusive, not failed', async () => {
    await h.close();
    h = await harness({ status: 503 });
    const r = await create('main', FAKE_API_KEY, { config: SCOPE_CONFIG });
    expect(r.body.check).toMatchObject({ ok: false, status: 'unknown', code: 'LB_UPSTREAM_UNAVAILABLE' });
    expect(r.text).not.toContain('forced status');
  });

  it('maps a rejected request to a wrong endpoint or environment', async () => {
    await h.close();
    h = await harness({ status: 400 });
    const r = await create('main', FAKE_API_KEY, { config: SCOPE_CONFIG });
    expect(r.body.check).toMatchObject({ ok: false, status: 'failed', code: 'LB_UPSTREAM_REJECTED' });
    expect(r.body.check.message).toMatch(/API kind|environment/);
  });

  it('tests on demand: needs a scope, uses the first scope that references it, can be pointed at one', async () => {
    const c = (await create()).body;
    const none = await h.api('admin', 'POST', `/credentials/${c.id}/test`);
    expect(none.status).toBe(400);
    expect(none.body.error.message).toMatch(/scope/);
    const scope = await h.api('admin', 'POST', '/scopes', {
      name: 'main_scope',
      config: SCOPE_CONFIG,
      credentialId: c.id,
    });
    expect(scope.status).toBe(201);
    // the scope save already checked the key
    expect(scope.body.check).toMatchObject({ ok: true });
    expect((await h.storage.getCredential(c.id))?.status).toBe('ok');
    const again = await h.api('admin', 'POST', `/credentials/${c.id}/test`);
    expect(again.body).toMatchObject({ ok: true, scope: 'main_scope' });
    const named = await h.api('admin', 'POST', `/credentials/${c.id}/test`, { scope: 'main_scope' });
    expect(named.body.ok).toBe(true);
    expect((await h.api('admin', 'POST', `/credentials/${c.id}/test`, { scope: 'missing' })).status).toBe(
      404,
    );
    expect(
      (
        await h.api('admin', 'POST', `/credentials/${c.id}/test`, {
          scope: 'main_scope',
          config: SCOPE_CONFIG,
        })
      ).status,
    ).toBe(400);
    const audit = (await h.storage.queryAudit({ action: 'admin' })).filter(
      (r) => r.name === 'credential.test',
    );
    expect(audit).toHaveLength(2);
  });

  it('replaces the key, re-checks it and refuses to delete a credential in use', async () => {
    const c = (await create('main', 'lb-test-WRONG-key-9999', { config: SCOPE_CONFIG })).body;
    expect(c.status).toBe('failed');
    const fixed = await h.api('admin', 'PUT', `/credentials/${c.id}/key`, {
      key: FAKE_API_KEY,
      probe: { config: SCOPE_CONFIG },
    });
    expect(fixed.body.status).toBe('ok');
    expect(fixed.text).not.toContain(FAKE_API_KEY);
    await h.api('admin', 'POST', '/scopes', { name: 's1', config: SCOPE_CONFIG, credentialId: c.id });
    const del = await h.api('admin', 'DELETE', `/credentials/${c.id}`);
    expect(del.status).toBe(409);
    await h.api('admin', 'DELETE', `/scopes/${(await h.storage.getScopeByName('s1'))?.id}`);
    expect((await h.api('admin', 'DELETE', `/credentials/${c.id}`)).status).toBe(204);
  });

  it('refuses a key in the URL or query by not having such a route', async () => {
    expect(
      (await h.api('admin', 'POST', `/credentials?key=${FAKE_API_KEY}`, { name: 'a', key: FAKE_API_KEY }))
        .status,
    ).toBe(201);
    expect((await h.api('admin', 'PUT', `/credentials/x/${FAKE_API_KEY}`)).status).toBe(404);
  });
});

describe('admin API: scopes, workspaces and grants', () => {
  // A Commerce scope must reference a credential: one shared key serves the scopes of these tests.
  const scope = async (name: string, extra: object = {}) => {
    const key = await h.storage.getCredentialByName('shared-key');
    const credentialId =
      key?.id ??
      (await h.api('admin', 'POST', '/credentials', { name: 'shared-key', key: FAKE_API_KEY })).body.id;
    return h.api('admin', 'POST', '/scopes', { name, config: SCOPE_CONFIG, credentialId, ...extra });
  };

  it('validates scope configuration with the core rules and refuses keys in it', async () => {
    const created = await scope('shop');
    expect(created.status).toBe(201);
    expect(created.body.config).toMatchObject({
      api: 'search',
      environmentId: SCOPE_CONFIG.environmentId,
      websiteCode: 'base',
    });
    const bad = await h.api('admin', 'POST', '/scopes', {
      name: 'bad',
      config: { ...SCOPE_CONFIG, storeCode: 'has space' },
    });
    expect(bad.status).toBe(400);
    expect(bad.body.error.message).toMatch(/store code/);
    for (const field of ['apiKey', 'credentialId', 'key']) {
      const r = await h.api('admin', 'POST', '/scopes', {
        name: 'k',
        config: { ...SCOPE_CONFIG, [field]: 'lb-secret-value-123' },
      });
      expect(r.status, field).toBe(400);
      expect(r.text).not.toContain('lb-secret-value-123');
    }
    expect((await h.api('admin', 'POST', '/scopes', { name: 'Bad Name', config: SCOPE_CONFIG })).status).toBe(
      400,
    );
    expect((await scope('shop')).status).toBe(409);
    expect(
      (
        await h.api('admin', 'POST', '/scopes', {
          name: 'opt',
          config: { api: 'optimizer', tenantId: 'lb-tenant-01', viewId: 'v1' },
          credentialId: 'x',
        })
      ).status,
    ).toBe(400);
    const opt = await h.api('admin', 'POST', '/scopes', {
      name: 'opt',
      config: { api: 'optimizer', tenantId: 'lb-tenant-01', viewId: 'v1' },
    });
    expect(opt.status).toBe(201);
    expect(opt.body.check).toBeNull();
  });

  it('updates a scope and refuses an unknown credential', async () => {
    const s = (await scope('shop')).body;
    const upd = await h.api('admin', 'PATCH', `/scopes/${s.id}`, {
      config: { ...SCOPE_CONFIG, customerGroup: '2' },
    });
    expect(upd.body.config.customerGroup).toBe('2');
    expect((await h.api('admin', 'PATCH', `/scopes/${s.id}`, { credentialId: 'nope' })).status).toBe(400);
    expect((await h.api('admin', 'PATCH', `/scopes/${s.id}`, {})).status).toBe(400);
  });

  it('manages workspaces within the hard limits and registry', async () => {
    await scope('shop');
    const ws = await h.api('admin', 'POST', '/workspaces', {
      name: 'team',
      scopes: ['shop'],
      defaultScope: 'shop',
      groups: ['core', 'search'],
      callBudget: 10,
    });
    expect(ws.status).toBe(201);
    expect(ws.body).toMatchObject({
      scopes: ['shop'],
      groups: ['core', 'search'],
      callBudget: 10,
      mode: 'stored',
    });
    // The admin group (ADR-0020) and the writes group (ADR-0021) are the owner's to enable.
    expect((await h.api('admin', 'POST', '/workspaces', { name: 'w1', groups: ['admin'] })).status).toBe(403);
    expect(
      (await h.api('owner', 'POST', '/workspaces', { name: 'w1', groups: ['core', 'admin'] })).status,
    ).toBe(201);
    expect((await h.api('admin', 'POST', '/workspaces', { name: 'w2', groups: ['writes'] })).status).toBe(
      403,
    );
    for (const body of [
      { name: 'w3', tools: ['no_such_tool'] },
      { name: 'w4', callBudget: 101 },
      { name: 'w5', scopes: ['missing'] },
      { name: 'w6', defaultScope: 'shop' },
      { name: 'w7', mode: 'pass-through', scopes: ['shop'] },
    ]) {
      expect((await h.api('admin', 'POST', '/workspaces', body)).status, JSON.stringify(body)).toBe(400);
    }
    expect((await h.api('admin', 'POST', '/workspaces', { name: 'team' })).status).toBe(409);
    const tools = await h.api('admin', 'PATCH', `/workspaces/${ws.body.id}`, {
      tools: ['whoami', 'search_products'],
      disabled: true,
    });
    expect(tools.body).toMatchObject({ tools: ['whoami', 'search_products'], disabled: true });
    expect(
      (await h.api('admin', 'PATCH', `/workspaces/${ws.body.id}`, { disabled: false })).body.disabled,
    ).toBe(false);
    await scope('other');
    const set = await h.api('admin', 'PUT', `/workspaces/${ws.body.id}/scopes`, {
      scopes: ['shop', 'other'],
    });
    expect(set.body.scopes).toEqual(['other', 'shop']);
    expect(
      (await h.api('admin', 'PUT', `/workspaces/${ws.body.id}/scopes`, { scopes: ['other'] })).status,
    ).toBe(400);
    expect((await h.api('admin', 'GET', '/workspaces')).body.items).toHaveLength(2);
    expect((await h.api('admin', 'DELETE', `/workspaces/${ws.body.id}`)).status).toBe(204);
  });

  it('grants can only narrow the workspace, one per user', async () => {
    await scope('shop');
    await scope('other');
    const ws = (
      await h.api('admin', 'POST', '/workspaces', {
        name: 'team',
        scopes: ['shop'],
        groups: ['core', 'search'],
        callBudget: 10,
      })
    ).body;
    const base = { workspaceId: ws.id, userId: h.users.member.id };
    for (const extra of [
      { scopes: ['other'] },
      { groups: ['catalog'] },
      { tools: ['nope'] },
      { callBudget: 11 },
    ]) {
      expect(
        (await h.api('admin', 'POST', '/grants', { ...base, ...extra })).status,
        JSON.stringify(extra),
      ).toBe(400);
    }
    const g = await h.api('admin', 'POST', '/grants', {
      ...base,
      scopes: ['shop'],
      groups: ['core'],
      callBudget: 5,
    });
    expect(g.status).toBe(201);
    expect((await h.api('admin', 'POST', '/grants', base)).status).toBe(409);
    expect((await h.api('admin', 'POST', '/grants', { ...base, userId: 'nobody' })).status).toBe(404);
    const patched = await h.api('admin', 'PATCH', `/grants/${g.body.id}`, { groups: null, callBudget: 3 });
    expect(patched.body).toMatchObject({ groups: null, callBudget: 3, scopes: ['shop'] });
    expect((await h.api('admin', 'PATCH', `/grants/${g.body.id}`, { callBudget: 50 })).status).toBe(400);
    expect((await h.api('admin', 'GET', `/grants?userId=${h.users.member.id}`)).body.items).toHaveLength(1);
    expect((await h.api('member', 'GET', '/me')).body.workspaces).toEqual(['team']);
    expect((await h.api('admin', 'DELETE', `/grants/${g.body.id}`)).status).toBe(204);
  });
});

describe('admin API: audit', () => {
  it('records every change with field names only, and pages with beforeId', async () => {
    const key = 'lb-super-secret-key-424242';
    const c = await h.api('admin', 'POST', '/credentials', { name: 'main', key });
    await h.api('admin', 'POST', '/users', { name: 'Zed', email: 'zed@example.com' });
    await h.api('admin', 'POST', '/scopes', { name: 'shop', config: SCOPE_CONFIG, credentialId: c.body.id });
    await h.api('admin', 'PATCH', `/users/${h.users.member.id}`, { disabled: true });
    const page = await h.api('admin', 'GET', '/audit?action=admin&limit=2');
    expect(page.status).toBe(200);
    expect(page.body.items).toHaveLength(2);
    expect(page.body.nextBeforeId).toBe(page.body.items[1].id);
    expect(page.text).not.toContain(key);
    const older = await h.api(
      'admin',
      'GET',
      `/audit?action=admin&beforeId=${page.body.nextBeforeId}&limit=100`,
    );
    const all = [...page.body.items, ...older.body.items];
    const created = all.find((r: any) => r.name === 'credential.create');
    expect(created).toMatchObject({
      action: 'admin',
      userId: h.users.admin.id,
      target: c.body.id,
      argNames: ['name', 'key'],
      outcome: 'ok',
    });
    expect(all.find((r: any) => r.name === 'user.create').argNames).toEqual(['name', 'email']);
    expect(all.find((r: any) => r.name === 'user.update').argNames).toEqual(['disabled']);
    expect(JSON.stringify(all)).not.toContain('zed@example.com');
    expect((await h.api('admin', 'GET', '/audit?limit=abc')).status).toBe(400);
    expect(
      (await h.api('admin', 'GET', `/audit?userId=${h.users.admin.id}`)).body.items.length,
    ).toBeGreaterThan(0);
  });
});

describe('admin API: OpenAPI', () => {
  it('serves the document to an authenticated caller only', async () => {
    expect((await h.api(undefined, 'GET', '/openapi.json')).status).toBe(401);
    const r = await h.api('member', 'GET', '/openapi.json');
    expect(r.status).toBe(200);
    expect(r.body.openapi).toBe('3.1.0');
    expect(Object.keys(r.body.paths)).toContain('/credentials/{id}/test');
    expect(
      r.body.paths['/credentials'].post.requestBody.content['application/json'].schema.properties.key,
    ).toBeDefined();
  });
});
