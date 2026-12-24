// SPDX-License-Identifier: Apache-2.0
// Admin key pairs on the team server (ADR-0020): owner-only API, sealed storage bound to the row, no secret in any
// answer or audit row, kind separation, tool selection with and without a credential, the pass-through and
// personal-scope refusals, and one signed request through the server to the fake admin API.
import { generateKeyPairSync } from 'node:crypto';
import { KeyRing, open, openAdminKeyPair, rotate, sealAdminKeyPair } from '@livesearch-bridge/auth';
import {
  ADMIN_PROBE,
  CORE_TOOLS,
  defineTool,
  probeAdmin,
  requireAdminScope,
  shapeResult,
} from '@livesearch-bridge/core';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { adminTestKeys, FAKE_ADMIN_API_KEY } from '../../core/test/harness/index.ts';
import { commerceScopeConfig } from '../src/admin/schemas.ts';
import { exportBundle } from '../src/index.ts';
import { storedKeysOpen } from '../src/keycheck.ts';
import {
  FAKE_API_KEY,
  FAKE_ENVIRONMENT_ID,
  FAKE_STORE,
  type Harness,
  makeHarness,
  noAudit,
  text,
} from './harness.ts';

const open_: Harness[] = [];
afterEach(async () => {
  await Promise.all(open_.splice(0).map((h) => h.close()));
});

/** A synthetic admin tool: signs the probe through the same client the real admin tools use. */
const probeTool = defineTool({
  name: 'lb_test_admin_probe',
  title: 'Admin probe',
  description: 'Test-only admin tool.',
  kind: 'read',
  group: 'admin',
  cost: 1,
  inputSchema: z.object({ scope: z.string().optional() }),
  async handler(args, ctx) {
    const scope = ctx.scopes.get(args.scope);
    requireAdminScope(scope, 'lb_test_admin_probe');
    await probeAdmin(ctx, scope);
    return shapeResult(ctx, { summary: 'admin ok' });
  },
});

async function make(options: Parameters<typeof makeHarness>[0] = {}): Promise<Harness> {
  const h = await makeHarness({ admin: true, tools: [...CORE_TOOLS, probeTool], ...options });
  // The loopback upstream must not replace the admin API key with the storefront one.
  h.setUpstreamKey(undefined);
  open_.push(h);
  return h;
}

const json = (body: unknown): RequestInit => ({
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

async function api(
  h: Harness,
  token: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; body: Record<string, unknown>; raw: string }> {
  const res = await h.request(`/admin/v1${path}`, {
    method,
    token,
    ...(body === undefined ? {} : json(body)),
  });
  const raw = await res.text();
  return { status: res.status, body: raw === '' ? {} : (JSON.parse(raw) as Record<string, unknown>), raw };
}

const API_KEY = FAKE_ADMIN_API_KEY;

async function pair() {
  const keys = await adminTestKeys();
  return { apiKey: API_KEY, privateKey: keys.privatePem };
}
const dashes = '-'.repeat(5);
const body64 = (pem: string): string =>
  pem
    .split('\n')
    .filter((l) => !l.startsWith(dashes) && l !== '')
    .join('');

interface World {
  h: Harness;
  owner: string;
  admin: string;
  member: string;
  scopeId: string;
}

async function world(options: Parameters<typeof make>[0] = {}): Promise<World> {
  const h = await make(options);
  const owner = await h.addUser('owner', 'owner', 'admin');
  const admin = await h.addUser('admin', 'admin', 'admin');
  const member = await h.addUser('member', 'member');
  await h.addWorkspace('main', 'member', { groups: ['core', 'search', 'catalog', 'diagnostics', 'admin'] });
  // `groups: null` never carries the admin group: the member's grant names it (only the owner may do that).
  await h.storage.updateGrant(
    'gr_main_member',
    { groups: ['core', 'search', 'catalog', 'diagnostics', 'admin'] },
    noAudit(),
  );
  return { h, owner, admin, member, scopeId: 'sc_main' };
}

async function createCredential(w: World, name = 'ops-admin'): Promise<{ id: string; raw: string }> {
  const res = await api(w.h, w.owner, 'POST', '/admin-credentials', {
    name,
    gateway: 'production',
    ...(await pair()),
  });
  expect(res.status, res.raw).toBe(201);
  return { id: res.body['id'] as string, raw: res.raw };
}

const toolNames = async (h: Harness, token: string, workspace = 'main'): Promise<string[]> => {
  const client = await h.connect(workspace, token);
  return (await client.listTools()).tools.map((t) => t.name);
};

describe('the admin API for admin key pairs', () => {
  it('lets an owner store a key pair, sealed and bound to its row, and never echoes a secret', async () => {
    const w = await world();
    const keys = await pair();
    const { id, raw } = await createCredential(w);
    expect(JSON.parse(raw)).toMatchObject({
      id,
      name: 'ops-admin',
      kind: 'admin-key-pair',
      gateway: 'production',
      hint: `…${API_KEY.slice(-4)}`,
      status: 'unknown',
      check: null,
    });
    // Neither secret, and no PEM text, in the answer, the list, the single read or the audit log.
    const everywhere = [
      raw,
      (await api(w.h, w.owner, 'GET', '/credentials')).raw,
      (await api(w.h, w.owner, 'GET', `/credentials/${id}`)).raw,
      JSON.stringify(await w.h.storage.queryAudit({ limit: 1000 })),
      w.h.logLines.join('\n'),
    ].join('\n');
    expect(everywhere).not.toContain(API_KEY);
    expect(everywhere).not.toContain(body64(keys.privateKey).slice(0, 40));
    expect(everywhere).not.toContain('PRIVATE KEY');
    expect(everywhere).not.toContain('sealed');
    const audit = (await w.h.storage.queryAudit({ limit: 1000 })).filter((r) =>
      r.name.startsWith('admin-credential'),
    );
    expect(audit.map((r) => [r.name, r.target])).toEqual([['admin-credential.create', id]]);
    expect(audit[0]?.argNames).toEqual(['name', 'gateway', 'apiKey', 'privateKey']);

    // The sealed value holds both secrets, is bound to the row id, and is not a storefront key.
    const row = await w.h.storage.getCredential(id);
    expect(row).toMatchObject({ kind: 'admin-key-pair', gateway: 'production' });
    const opened = await openAdminKeyPair(w.h.ring, id, row?.sealed ?? '');
    expect(opened.apiKey.reveal()).toBe(API_KEY);
    expect(opened.privateKey.reveal()).toBe(keys.privateKey);
    await expect(openAdminKeyPair(w.h.ring, 'other-id', row?.sealed ?? '')).rejects.toThrow();
    await expect(open(w.h.ring, 'storefront-key', id, row?.sealed ?? '')).rejects.toThrow();
  });

  it('refuses everything to an admin and a member, whatever the route', async () => {
    const w = await world();
    const { id } = await createCredential(w);
    const attempts: Array<[string, string, unknown?]> = [
      ['POST', '/admin-credentials', { name: 'x', ...(await pair()) }],
      ['PUT', `/admin-credentials/${id}/key`, await pair()],
      ['POST', `/admin-credentials/${id}/test`, { scope: 'scope-main' }],
      ['DELETE', `/admin-credentials/${id}`],
      ['PUT', `/scopes/${w.scopeId}/admin-credential`, { credentialId: id }],
      ['DELETE', `/scopes/${w.scopeId}/admin-credential`],
    ];
    for (const [method, path, body] of attempts) {
      const res = await api(w.h, w.admin, method, path, body);
      expect(res.status, `${method} ${path}: ${res.raw}`).toBe(403);
      // A member has no admin token at all.
      expect((await api(w.h, w.member, method, path, body)).status).toBe(401);
    }
    expect(await w.h.storage.getCredential(id)).toBeDefined();
    expect((await w.h.storage.getScope(w.scopeId))?.adminCredentialId).toBeNull();
    // An admin can still read the list, which shows only name, kind, gateway, hint and status.
    const list = await api(w.h, w.admin, 'GET', '/credentials');
    expect(list.status).toBe(200);
    expect(list.raw).not.toContain(API_KEY);
  });

  it('refuses a private key that is not a usable PKCS#8 RSA PEM, with the conversion hint, and stores nothing', async () => {
    const w = await world();
    const good = await pair();
    const pkcs1 = `${dashes}BEGIN RSA PRIVATE KEY${dashes}\n${body64(good.privateKey)}\n${dashes}END RSA PRIVATE KEY${dashes}\n`;
    const encrypted = `${dashes}BEGIN ENCRYPTED PRIVATE KEY${dashes}\n${body64(good.privateKey)}\n${dashes}END ENCRYPTED PRIVATE KEY${dashes}\n`;
    const ec = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
      'sign',
    ])) as unknown as {
      privateKey: never;
    };
    const ecDer = new Uint8Array((await crypto.subtle.exportKey('pkcs8', ec.privateKey)) as ArrayBuffer);
    let bin = '';
    for (const b of ecDer) bin += String.fromCharCode(b);
    const ecPem = `${dashes}BEGIN PRIVATE KEY${dashes}\n${btoa(bin)}\n${dashes}END PRIVATE KEY${dashes}\n`;
    const small = generateKeyPairSync('rsa', { modulusLength: 1024 }).privateKey.export({
      type: 'pkcs8',
      format: 'pem',
    }) as string;
    const cases: Array<[string, string, RegExp]> = [
      ['a 1024-bit key', small, /fewer than 2048 bits/],
      ['pkcs1', pkcs1, /openssl pkcs8 -topk8 -nocrypt/],
      ['encrypted', encrypted, /passphrase/],
      ['garbage', 'x'.repeat(200), /PKCS#8/],
      ['an EC key', ecPem, /not an RSA private key/],
    ];
    for (const [label, privateKey, message] of cases) {
      const res = await api(w.h, w.owner, 'POST', '/admin-credentials', {
        name: 'bad-key',
        apiKey: API_KEY,
        privateKey,
      });
      expect(res.status, label).toBe(400);
      expect(res.raw, label).toMatch(message);
      expect(res.raw, label).not.toContain(body64(good.privateKey).slice(0, 30));
    }
    expect(await w.h.storage.getCredentialByName('bad-key')).toBeUndefined();
  });

  it('replaces the key pair (and gateway) and deletes only a detached one', async () => {
    const w = await world();
    const { id } = await createCredential(w);
    const attach = await api(w.h, w.owner, 'PUT', `/scopes/${w.scopeId}/admin-credential`, {
      credentialId: id,
    });
    expect(attach.status, attach.raw).toBe(200);
    expect(attach.body['adminCredentialId']).toBe(id);
    expect((await api(w.h, w.owner, 'DELETE', `/admin-credentials/${id}`)).status).toBe(409);

    const replaced = await api(w.h, w.owner, 'PUT', `/admin-credentials/${id}/key`, {
      ...(await pair()),
      apiKey: 'lb-test-admin-key-new-0002',
      gateway: 'sandbox',
    });
    expect(replaced.status, replaced.raw).toBe(200);
    expect(replaced.body).toMatchObject({ gateway: 'sandbox', hint: '…0002' });
    expect(replaced.raw).not.toContain('lb-test-admin-key-new');
    const row = await w.h.storage.getCredential(id);
    expect((await openAdminKeyPair(w.h.ring, id, row?.sealed ?? '')).apiKey.reveal()).toBe(
      'lb-test-admin-key-new-0002',
    );

    expect((await api(w.h, w.owner, 'DELETE', `/scopes/${w.scopeId}/admin-credential`)).status).toBe(200);
    expect((await api(w.h, w.owner, 'DELETE', `/admin-credentials/${id}`)).status).toBe(204);
    expect(await w.h.storage.getCredential(id)).toBeUndefined();
    const names = (await w.h.storage.queryAudit({ limit: 1000 })).map((r) => r.name);
    for (const name of [
      'admin-credential.create',
      'scope.admin-attach',
      'admin-credential.set-key',
      'scope.admin-detach',
      'admin-credential.delete',
    ]) {
      expect(names).toContain(name);
    }
  });

  it('keeps the two kinds apart in every route', async () => {
    const w = await world();
    const { id } = await createCredential(w);
    // A storefront key id cannot be attached as admin; an admin key pair cannot be the storefront credential.
    expect(
      (await api(w.h, w.owner, 'PUT', `/scopes/${w.scopeId}/admin-credential`, { credentialId: 'cr_main' }))
        .status,
    ).toBe(400);
    const patch = await api(w.h, w.owner, 'PATCH', `/scopes/${w.scopeId}`, { credentialId: id });
    expect(patch.status, patch.raw).toBe(400);
    // The storefront credential routes refuse an admin key pair, and the admin routes do not see a storefront key.
    expect(
      (await api(w.h, w.owner, 'PUT', `/credentials/${id}/key`, { key: 'lb-test-key-other-0001' })).status,
    ).toBe(400);
    expect((await api(w.h, w.owner, 'DELETE', `/credentials/${id}`)).status).toBe(400);
    expect((await api(w.h, w.owner, 'DELETE', '/admin-credentials/cr_main')).status).toBe(404);
    expect((await api(w.h, w.owner, 'PUT', '/admin-credentials/cr_main/key', await pair())).status).toBe(404);
    // The database refuses it too, on any path.
    await expect(w.h.storage.updateScope(w.scopeId, { credentialId: id }, 1, noAudit())).rejects.toThrow();
  });

  it('checks a stored key pair with one signed read-only request, and reports failures in our own words', async () => {
    const w = await world();
    const { id } = await createCredential(w);
    await api(w.h, w.owner, 'PUT', `/scopes/${w.scopeId}/admin-credential`, { credentialId: id });
    const ok = await api(w.h, w.owner, 'POST', `/admin-credentials/${id}/test`);
    expect(ok.status, ok.raw).toBe(200);
    expect(ok.body).toMatchObject({ ok: true, status: 'ok', code: null });
    expect(w.h.fake.admin.requests.map((r) => r.operationName)).toEqual(['LbAdminProbe']);
    expect(w.h.fake.admin.requests[0]?.headers['magento-environment-id']).toBe(FAKE_ENVIRONMENT_ID);
    expect((await w.h.storage.getCredential(id))?.status).toBe('ok');

    // A different private key: the gateway answers 403 with no reason; the answer names the usual causes.
    w.h.clock.advance(5_000);
    const other = (await crypto.subtle.generateKey(
      {
        name: 'RSASSA-PKCS1-v1_5',
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: 'SHA-256',
      },
      true,
      ['sign'],
    )) as unknown as { privateKey: never };
    const der = new Uint8Array((await crypto.subtle.exportKey('pkcs8', other.privateKey)) as ArrayBuffer);
    let bin = '';
    for (const b of der) bin += String.fromCharCode(b);
    const otherPem = `${dashes}BEGIN PRIVATE KEY${dashes}\n${btoa(bin)}\n${dashes}END PRIVATE KEY${dashes}\n`;
    const replaced = await api(w.h, w.owner, 'PUT', `/admin-credentials/${id}/key`, {
      apiKey: API_KEY,
      privateKey: otherPem,
      probe: { scope: 'scope-main' },
    });
    expect(replaced.status, replaced.raw).toBe(200);
    expect(replaced.body['check']).toMatchObject({
      ok: false,
      status: 'failed',
      code: 'LB_UPSTREAM_FORBIDDEN',
    });
    expect(JSON.stringify(replaced.body)).toMatch(/does not say why/);
    expect((await w.h.storage.getCredential(id))?.statusCode).toBe('LB_UPSTREAM_FORBIDDEN');
    // A check needs a scope: none attached and none named is our own 400.
    await api(w.h, w.owner, 'DELETE', `/scopes/${w.scopeId}/admin-credential`);
    w.h.clock.advance(5_000);
    expect((await api(w.h, w.owner, 'POST', `/admin-credentials/${id}/test`)).status).toBe(400);
    const audit = JSON.stringify(await w.h.storage.queryAudit({ limit: 1000 }));
    expect(audit).not.toContain(API_KEY);
    expect(audit).not.toContain('PRIVATE KEY');
  });

  it('stores a normalised admin URL on a scope (P7-09) and refuses a bad one, on Optimizer too', async () => {
    const w = await world();
    const commerce = {
      api: 'search',
      environment: 'production',
      environmentId: FAKE_ENVIRONMENT_ID,
      ...FAKE_STORE,
      customerGroup: '0',
    };
    const ok = await api(w.h, w.owner, 'POST', '/scopes', {
      name: 'linked',
      credentialId: 'cr_main',
      config: { ...commerce, adminUrl: 'https://admin.example.test/admin/' },
    });
    expect(ok.status, ok.raw).toBe(201);
    expect((ok.body['config'] as Record<string, unknown>)['adminUrl']).toBe(
      'https://admin.example.test/admin',
    );
    for (const bad of [
      'http://admin.example.test',
      'https://u:p@admin.example.test',
      'https://a.test/?q=1',
    ]) {
      const r = await api(w.h, w.owner, 'POST', '/scopes', {
        name: 'bad',
        config: { ...commerce, adminUrl: bad },
      });
      expect(r.status, bad).toBe(400);
    }
    const optimizer = await api(w.h, w.owner, 'POST', '/scopes', {
      name: 'view2',
      config: {
        api: 'optimizer',
        environment: 'production',
        region: 'na1',
        tenantId: 'tenant-1',
        viewId: 'view-1',
        adminUrl: 'https://admin.example.test',
      },
    });
    expect(optimizer.status).toBe(400);
  });

  it('keeps a Commerce Optimizer scope and a storefront-only scope config from carrying an admin credential', async () => {
    const w = await world();
    const { id } = await createCredential(w);
    const created = await api(w.h, w.owner, 'POST', '/scopes', {
      name: 'view',
      config: {
        api: 'optimizer',
        environment: 'production',
        region: 'na1',
        tenantId: 'tenant-1',
        viewId: 'view-1',
      },
    });
    expect(created.status, created.raw).toBe(201);
    const attach = await api(w.h, w.owner, 'PUT', `/scopes/${created.body['id']}/admin-credential`, {
      credentialId: id,
    });
    expect(attach.status).toBe(400);
    // Switching a scope that has an admin credential to Optimizer is refused until it is detached.
    await api(w.h, w.owner, 'PUT', `/scopes/${w.scopeId}/admin-credential`, { credentialId: id });
    const switched = await api(w.h, w.owner, 'PATCH', `/scopes/${w.scopeId}`, {
      config: {
        api: 'optimizer',
        environment: 'production',
        region: 'na1',
        tenantId: 'tenant-1',
        viewId: 'view-1',
      },
      credentialId: null,
    });
    expect(switched.status, switched.raw).toBe(400);
  });

  it('leaves the configuration of a scope with an admin credential to the owner', async () => {
    const w = await world();
    const { id } = await createCredential(w);
    await api(w.h, w.owner, 'PUT', `/scopes/${w.scopeId}/admin-credential`, { credentialId: id });
    const config = {
      api: 'catalog-service',
      environment: 'production',
      environmentId: 'lb-test-0000-env-2',
      ...FAKE_STORE,
      customerGroup: '0',
    };
    expect((await api(w.h, w.admin, 'PATCH', `/scopes/${w.scopeId}`, { config })).status).toBe(403);
    expect((await api(w.h, w.owner, 'PATCH', `/scopes/${w.scopeId}`, { config })).status).toBe(200);
  });
});

describe('the admin group on a workspace', () => {
  const create = (w: World, token: string, body: Record<string, unknown>) =>
    api(w.h, token, 'POST', '/workspaces', body);

  it('is accepted for an owner, refused to an admin, writes by the owner only, and never in pass-through', async () => {
    const w = await world();
    const groups = ['core', 'admin'];
    expect((await create(w, w.owner, { name: 'with-admin', groups })).status).toBe(201);
    expect((await create(w, w.admin, { name: 'by-admin', groups })).status).toBe(403);
    expect((await create(w, w.owner, { name: 'with-writes', groups: ['core', 'writes'] })).status).toBe(201);
    expect((await create(w, w.admin, { name: 'writes-by-admin', groups: ['core', 'writes'] })).status).toBe(
      403,
    );
    expect((await create(w, w.owner, { name: 'pt-admin', mode: 'pass-through', groups })).status).toBe(400);
    // Patching: an admin cannot add the group, an owner can, and a pass-through workspace cannot take it.
    const plain = await create(w, w.owner, { name: 'plain' });
    const id = plain.body['id'] as string;
    expect((await api(w.h, w.admin, 'PATCH', `/workspaces/${id}`, { groups })).status).toBe(403);
    expect((await api(w.h, w.owner, 'PATCH', `/workspaces/${id}`, { groups })).status).toBe(200);
    expect((await api(w.h, w.admin, 'PATCH', `/workspaces/${id}`, { callBudget: 5 })).status).toBe(200);
    expect((await api(w.h, w.owner, 'PATCH', `/workspaces/${id}`, { mode: 'pass-through' })).status).toBe(
      400,
    );
  });
});

describe('tool selection on the team server', () => {
  it('offers admin tools only with the group enabled and an admin credential on a scope the caller reaches', async () => {
    const w = await world();
    expect(await toolNames(w.h, w.member)).not.toContain('lb_test_admin_probe');
    const { id } = await createCredential(w);
    // The group is on, a credential exists, but no scope has it yet.
    expect(await toolNames(w.h, w.member)).not.toContain('lb_test_admin_probe');
    await api(w.h, w.owner, 'PUT', `/scopes/${w.scopeId}/admin-credential`, { credentialId: id });
    expect(await toolNames(w.h, w.member)).toContain('lb_test_admin_probe');
    // The group off: not offered, credential or not.
    await api(w.h, w.owner, 'PATCH', '/workspaces/ws_main', { groups: ['core', 'search', 'catalog'] });
    expect(await toolNames(w.h, w.member)).not.toContain('lb_test_admin_probe');
    await api(w.h, w.owner, 'PATCH', '/workspaces/ws_main', { groups: ['core', 'admin'] });
    expect(await toolNames(w.h, w.member)).toContain('lb_test_admin_probe');
  });

  it('calls the admin API end to end with the stored key pair, and a broken key pair only costs the admin tools', async () => {
    const w = await world();
    const { id } = await createCredential(w);
    await api(w.h, w.owner, 'PUT', `/scopes/${w.scopeId}/admin-credential`, { credentialId: id });
    const client = await w.h.connect('main', w.member);
    const result = await client.callTool({ name: 'lb_test_admin_probe', arguments: {} });
    expect(text(result)).toContain('admin ok');
    expect(w.h.fake.admin.requests.map((r) => r.operationName)).toEqual(['LbAdminProbe']);
    expect(w.h.fake.admin.requests[0]?.claims).toBeDefined();
    // Neither secret reached the audit log, the logs or the answer.
    const trail = JSON.stringify(await w.h.storage.queryAudit({ limit: 1000 })) + w.h.logLines.join('\n');
    expect(trail).not.toContain(API_KEY);
    expect(trail).not.toContain('PRIVATE KEY');
    expect(ADMIN_PROBE.api).toBe('admin');

    // Seal the value under another record id: it cannot be opened, so the scope loses its admin credential, the
    // admin tool disappears from the list, and the storefront tools keep working.
    const row = await w.h.storage.getCredential(id);
    await w.h.storage.updateCredentialSecret(
      id,
      await sealAdminKeyPair(w.h.ring, 'another-row', await pair()),
      row?.hint ?? '0001',
      w.h.clock.now(),
      noAudit(),
    );
    const names = await toolNames(w.h, w.member);
    expect(names).not.toContain('lb_test_admin_probe');
    expect(names).toContain('search_products');
    expect(w.h.logLines.join('\n')).toContain('admin credential skipped');
  });

  it('never offers admin tools in a pass-through workspace, whatever its stored groups say', async () => {
    const w = await world();
    const now = w.h.clock.now();
    await w.h.storage.createWorkspace(
      {
        id: 'ws_pt',
        name: 'pt',
        mode: 'pass-through',
        groups: ['core', 'admin'],
        tools: null,
        callBudget: 20,
        dailyQuota: null,
        defaultScope: null,
        memberScopes: false,
        disabledAt: null,
        createdAt: now,
        updatedAt: now,
      },
      [],
      noAudit(),
    );
    await w.h.storage.createGrant(
      {
        id: 'gr_pt',
        workspaceId: 'ws_pt',
        userId: 'member',
        scopes: null,
        groups: null,
        tools: null,
        callBudget: null,
        createdAt: now,
      },
      noAudit(),
    );
    const client = await w.h.connect('pt', w.member, 'legacy', {
      'LB-Api-Key': 'lb-test-key-pass-through-0001',
      'LB-Environment-Id': FAKE_ENVIRONMENT_ID,
    });
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toContain('whoami');
    expect(names).not.toContain('lb_test_admin_probe');
  });

  it('never gives a personal scope an admin credential', () => {
    const config = {
      api: 'catalog-service',
      environment: 'production',
      environmentId: FAKE_ENVIRONMENT_ID,
      ...FAKE_STORE,
      customerGroup: '0',
    };
    expect(commerceScopeConfig.safeParse(config).success).toBe(true);
    const withAdmin = commerceScopeConfig.safeParse({
      ...config,
      admin: { apiKey: API_KEY, privateKey: 'x'.repeat(100), gateway: 'production' },
    });
    expect(withAdmin.success).toBe(false);
  });
});

describe('moving and rotating admin key pairs', () => {
  it('rotates the sealed value to a new master key, and /readyz opens it', async () => {
    const w = { h: await make(), owner: '' } as unknown as World;
    w.owner = await w.h.addUser('owner', 'owner', 'admin');
    const { id } = await createCredential(w);
    expect(await storedKeysOpen(w.h.storage, w.h.ring)).toBe(true);
    const oldKey = crypto.getRandomValues(new Uint8Array(32));
    const newKey = crypto.getRandomValues(new Uint8Array(32));
    const oldRing = await KeyRing.fromKeys([oldKey]);
    const row = await w.h.storage.getCredential(id);
    await w.h.storage.updateCredentialSecret(
      id,
      await sealAdminKeyPair(oldRing, id, await pair()),
      row?.hint ?? '0001',
      w.h.clock.now(),
      noAudit(),
    );
    const onlyNew = await KeyRing.fromKeys([newKey]);
    expect(await storedKeysOpen(w.h.storage, onlyNew)).toBe(false);
    const result = await rotate(w.h.storage, await KeyRing.fromKeys([newKey, oldKey]));
    expect(result).toMatchObject({ resealed: 1, failed: 0, remaining: 0 });
    const after = await w.h.storage.getCredential(id);
    expect((await openAdminKeyPair(onlyNew, id, after?.sealed ?? '')).apiKey.reveal()).toBe(API_KEY);
    expect(await storedKeysOpen(w.h.storage, onlyNew)).toBe(true);
  });

  it('exports and imports an admin key pair with the scope that carries it', async () => {
    const src = await world();
    const { id } = await createCredential(src);
    await api(src.h, src.owner, 'PUT', `/scopes/${src.scopeId}/admin-credential`, { credentialId: id });
    const exported = await exportBundle({ storage: src.h.storage, ring: src.h.ring, clock: src.h.clock });
    expect(exported.counts.credentials).toBe(2);
    const wire = JSON.stringify(exported.bundle);
    expect(wire).not.toContain(API_KEY);
    expect(wire).not.toContain('PRIVATE KEY');
    const dst = await make({ bootstrapSecret: 'bootstrap-secret-for-tests-0123456789abcdef' });
    const res = await dst.request('/admin/v1/bootstrap', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'lb-bootstrap-secret': 'bootstrap-secret-for-tests-0123456789abcdef',
        'lb-transfer-key': exported.transferKey,
      },
      body: JSON.stringify({ import: exported.bundle }),
    });
    expect(res.status, await res.clone().text()).toBe(201);
    const row = await dst.storage.getCredential(id);
    expect(row).toMatchObject({ kind: 'admin-key-pair', gateway: 'production' });
    const opened = await openAdminKeyPair(dst.ring, id, row?.sealed ?? '');
    expect(opened.apiKey.reveal()).toBe(API_KEY);
    expect((await dst.storage.getScope(src.scopeId))?.adminCredentialId).toBe(id);
    expect((await dst.storage.queryAudit({ limit: 100 })).map((r) => r.name)).toContain(
      'admin-credential.create',
    );
  });
});

// ---- who sees admin data is the owner's alone (ADR-0020)
describe('owner-only changes to who reads admin data', () => {
  const grantBody = (userId: string, over: Record<string, unknown> = {}) => ({
    workspaceId: 'ws_main',
    userId,
    scopes: null,
    groups: null,
    tools: null,
    callBudget: null,
    ...over,
  });
  const errorText = (res: { body: Record<string, unknown> }): string =>
    String((res.body['error'] as { message?: unknown } | undefined)?.message);
  const auditNames = async (w: World): Promise<string[]> =>
    (await w.h.storage.queryAudit({ limit: 1000 })).map((r) => r.name);

  /** A world with a second workspace without the group and a second member, and the key pair attached to scope-main. */
  async function ownerWorld() {
    const w = await world();
    await w.h.addWorkspace('plain', 'member', { groups: ['core', 'search'] });
    const m2 = await w.h.addUser('m2', 'member');
    const { id } = await createCredential(w);
    await api(w.h, w.owner, 'PUT', `/scopes/${w.scopeId}/admin-credential`, { credentialId: id });
    return { ...w, m2, credentialId: id };
  }

  it("POST /grants: naming admin is the owner's, with our message; an administrator may still grant the rest", async () => {
    const w = await ownerWorld();
    const before = (await auditNames(w)).length;
    const refused = await api(
      w.h,
      w.admin,
      'POST',
      '/grants',
      grantBody('m2', { groups: ['core', 'admin'] }),
    );
    expect(refused.status, refused.raw).toBe(403);
    expect(errorText(refused)).toMatch(/needs the owner role: give a grant the admin group/);
    expect(errorText(refused)).toMatch(/ADR-0020/);
    expect((await api(w.h, w.member, 'POST', '/grants', grantBody('m2', { groups: ['admin'] }))).status).toBe(
      401,
    );
    expect(await w.h.storage.listGrants({ workspaceId: 'ws_main', userId: 'm2' })).toEqual([]);
    expect(await auditNames(w)).toHaveLength(before);

    // groups null on a workspace that has admin means "every group except admin": allowed to an administrator.
    const all = await api(w.h, w.admin, 'POST', '/grants', grantBody('m2'));
    expect(all.status, all.raw).toBe(201);
    expect(all.body['groups']).toBeNull();
    expect(await toolNames(w.h, w.m2)).not.toContain('lb_test_admin_probe');
    // Explicit groups without admin are allowed too (on a second grant: one grant per user).
    await api(w.h, w.admin, 'DELETE', `/grants/${all.body['id']}`);
    expect((await api(w.h, w.admin, 'POST', '/grants', grantBody('m2', { groups: ['core'] }))).status).toBe(
      201,
    );
    // The owner may name it, and it is audited.
    await api(w.h, w.owner, 'DELETE', `/grants/${(await w.h.storage.listGrants({ userId: 'm2' }))[0]?.id}`);
    const given = await api(w.h, w.owner, 'POST', '/grants', grantBody('m2', { groups: ['core', 'admin'] }));
    expect(given.status, given.raw).toBe(201);
    expect(await toolNames(w.h, w.m2)).toContain('lb_test_admin_probe');
    expect(await auditNames(w)).toContain('grant.create');
  });

  it('POST /grants on a workspace without the group: nothing to widen, naming admin is a plain 400', async () => {
    const w = await ownerWorld();
    const plain = (userId: string, over: Record<string, unknown> = {}) =>
      grantBody(userId, { workspaceId: 'ws_plain', ...over });
    expect((await api(w.h, w.admin, 'POST', '/grants', plain('m2'))).status).toBe(201);
    await api(w.h, w.owner, 'DELETE', `/grants/${(await w.h.storage.listGrants({ userId: 'm2' }))[0]?.id}`);
    expect((await api(w.h, w.admin, 'POST', '/grants', plain('m2', { groups: ['admin'] }))).status).toBe(400);
  });

  it("PATCH /grants: a grant that gives admin, before or after the change, is the owner's", async () => {
    const w = await ownerWorld();
    const adminGrant = 'gr_main_member';
    const patches: Array<[string, Record<string, unknown>]> = [
      ['narrowing an admin grant', { callBudget: 3 }],
      ['clearing its groups', { groups: null }],
      ['dropping admin from it', { groups: ['core'] }],
    ];
    for (const [label, body] of patches) {
      const res = await api(w.h, w.admin, 'PATCH', `/grants/${adminGrant}`, body);
      expect(res.status, `${label}: ${res.raw}`).toBe(403);
      expect(errorText(res)).toMatch(/change a grant that gives the admin group/);
    }
    expect((await api(w.h, w.member, 'PATCH', `/grants/${adminGrant}`, { callBudget: 3 })).status).toBe(401);
    expect((await w.h.storage.getGrant(adminGrant))?.groups).toContain('admin');

    // A grant without admin cannot be given admin by an administrator either.
    const plain = await api(w.h, w.owner, 'POST', '/grants', grantBody('m2', { groups: ['core'] }));
    const id = plain.body['id'] as string;
    expect((await api(w.h, w.admin, 'PATCH', `/grants/${id}`, { groups: ['core', 'admin'] })).status).toBe(
      403,
    );
    expect((await api(w.h, w.admin, 'PATCH', `/grants/${id}`, { callBudget: 4 })).status).toBe(200);
    expect((await api(w.h, w.owner, 'PATCH', `/grants/${id}`, { groups: ['core', 'admin'] })).status).toBe(
      200,
    );
    expect(await toolNames(w.h, w.m2)).toContain('lb_test_admin_probe');
    // Removing a grant only reduces exposure: an administrator may.
    expect((await api(w.h, w.admin, 'DELETE', `/grants/${id}`)).status).toBe(204);
    expect(await auditNames(w)).toContain('grant.update');
  });

  it('PUT /workspaces/:id/scopes: owner only on a workspace with the group, or when a scope with a key pair moves', async () => {
    const w = await ownerWorld();
    // ws_main has the group.
    const same = { scopes: ['scope-main'] };
    const refused = await api(w.h, w.admin, 'PUT', '/workspaces/ws_main/scopes', {
      scopes: ['scope-main', 'scope-plain'],
    });
    expect(refused.status, refused.raw).toBe(403);
    expect(errorText(refused)).toMatch(/workspace that has the admin group/);
    expect((await api(w.h, w.member, 'PUT', '/workspaces/ws_main/scopes', same)).status).toBe(401);
    // A change that changes nothing is not a change.
    expect((await api(w.h, w.admin, 'PUT', '/workspaces/ws_main/scopes', same)).status).toBe(200);
    expect(
      (
        await api(w.h, w.owner, 'PUT', '/workspaces/ws_main/scopes', {
          scopes: ['scope-main', 'scope-plain'],
        })
      ).status,
    ).toBe(200);

    // ws_plain has no admin group: adding or removing the scope that carries the key pair is still the owner's.
    const addKeyed = await api(w.h, w.admin, 'PUT', '/workspaces/ws_plain/scopes', {
      scopes: ['scope-plain', 'scope-main'],
    });
    expect(addKeyed.status, addKeyed.raw).toBe(403);
    expect(errorText(addKeyed)).toMatch(/scope that has an admin key pair attached/);
    expect(
      (
        await api(w.h, w.owner, 'PUT', '/workspaces/ws_plain/scopes', {
          scopes: ['scope-plain', 'scope-main'],
        })
      ).status,
    ).toBe(200);
    expect(
      (await api(w.h, w.admin, 'PUT', '/workspaces/ws_plain/scopes', { scopes: ['scope-plain'] })).status,
    ).toBe(403);
    // Scopes without a key pair are the administrator's, as before.
    await api(w.h, w.owner, 'PUT', '/workspaces/ws_plain/scopes', { scopes: ['scope-plain'] });
    const free = await api(w.h, w.owner, 'POST', '/scopes', {
      name: 'free',
      credentialId: 'cr_plain',
      config: {
        api: 'search',
        environment: 'production',
        environmentId: FAKE_ENVIRONMENT_ID,
        ...FAKE_STORE,
        customerGroup: '0',
      },
    });
    expect(free.status, free.raw).toBe(201);
    expect(
      (await api(w.h, w.admin, 'PUT', '/workspaces/ws_plain/scopes', { scopes: ['scope-plain', 'free'] }))
        .status,
    ).toBe(200);
    expect(await auditNames(w)).toContain('workspace.set-scopes');
  });

  it("DELETE /scopes/:id: a scope with a key pair is the owner's; any other is the administrator's", async () => {
    const w = await ownerWorld();
    const refused = await api(w.h, w.admin, 'DELETE', `/scopes/${w.scopeId}`);
    expect(refused.status, refused.raw).toBe(403);
    expect(errorText(refused)).toMatch(/delete a scope that has an admin key pair attached/);
    expect((await api(w.h, w.member, 'DELETE', `/scopes/${w.scopeId}`)).status).toBe(401);
    expect(await w.h.storage.getScope(w.scopeId)).toBeDefined();
    expect((await api(w.h, w.admin, 'DELETE', '/scopes/sc_plain')).status).toBe(204);
    expect((await api(w.h, w.owner, 'DELETE', `/scopes/${w.scopeId}`)).status).toBe(204);
    expect(await auditNames(w)).toEqual(expect.arrayContaining(['scope.delete']));
  });

  it('enabling admin on a workspace later does not reach its existing all-groups grants', async () => {
    const w = await ownerWorld();
    await api(w.h, w.owner, 'PUT', '/scopes/sc_plain/admin-credential', { credentialId: w.credentialId });
    // ws_plain: a grant with groups null from before; the key pair is on its scope.
    expect((await w.h.storage.getGrant('gr_plain_member'))?.groups).toBeNull();
    expect(await toolNames(w.h, w.member, 'plain')).not.toContain('lb_test_admin_probe');
    // The owner turns the group on: the all-groups grant does not gain it.
    const on = await api(w.h, w.owner, 'PATCH', '/workspaces/ws_plain', {
      groups: ['core', 'search', 'admin'],
    });
    expect(on.status, on.raw).toBe(200);
    expect(await toolNames(w.h, w.member, 'plain')).not.toContain('lb_test_admin_probe');
    // Only naming it in the grant (the owner's act) gives it.
    expect(
      (await api(w.h, w.admin, 'PATCH', '/grants/gr_plain_member', { groups: ['core', 'admin'] })).status,
    ).toBe(403);
    expect(
      (await api(w.h, w.owner, 'PATCH', '/grants/gr_plain_member', { groups: ['core', 'admin'] })).status,
    ).toBe(200);
    expect(await toolNames(w.h, w.member, 'plain')).toContain('lb_test_admin_probe');
  });

  it('throttles the admin credential check like a scope check', async () => {
    const w = await ownerWorld();
    w.h.clock.advance(5_000);
    expect((await api(w.h, w.owner, 'POST', `/admin-credentials/${w.credentialId}/test`)).status).toBe(200);
    const again = await api(w.h, w.owner, 'POST', `/admin-credentials/${w.credentialId}/test`);
    expect(again.status, again.raw).toBe(409);
    expect(again.raw).toMatch(/checked a moment ago/);
    expect(w.h.fake.admin.requests).toHaveLength(1);
    w.h.clock.advance(5_000);
    expect((await api(w.h, w.owner, 'POST', `/admin-credentials/${w.credentialId}/test`)).status).toBe(200);
  });
});

describe('an admin API key equal to the storefront key', () => {
  const sameKeyText = /same as the storefront API key/;

  it('is refused when the key pair is attached to a scope whose storefront key it equals', async () => {
    const w = await world();
    const same = await api(w.h, w.owner, 'POST', '/admin-credentials', {
      name: 'same-key',
      gateway: 'production',
      apiKey: FAKE_API_KEY,
      privateKey: (await pair()).privateKey,
    });
    expect(same.status, same.raw).toBe(201);
    const attach = await api(w.h, w.owner, 'PUT', `/scopes/${w.scopeId}/admin-credential`, {
      credentialId: same.body['id'],
    });
    expect(attach.status, attach.raw).toBe(400);
    expect(attach.raw).toMatch(sameKeyText);
    expect(attach.raw).not.toContain(FAKE_API_KEY);
    expect((await w.h.storage.getScope(w.scopeId))?.adminCredentialId).toBeNull();
  });

  it('is refused when either key is replaced to equal the other on an attached scope', async () => {
    const w = await world();
    const { id } = await createCredential(w);
    await api(w.h, w.owner, 'PUT', `/scopes/${w.scopeId}/admin-credential`, { credentialId: id });
    const rotateAdmin = await api(w.h, w.owner, 'PUT', `/admin-credentials/${id}/key`, {
      apiKey: FAKE_API_KEY,
      privateKey: (await pair()).privateKey,
    });
    expect(rotateAdmin.status, rotateAdmin.raw).toBe(400);
    expect(rotateAdmin.raw).toMatch(sameKeyText);
    const rotateStorefront = await api(w.h, w.admin, 'PUT', '/credentials/cr_main/key', { key: API_KEY });
    expect(rotateStorefront.status, rotateStorefront.raw).toBe(400);
    expect(rotateStorefront.raw).toMatch(sameKeyText);
    expect(rotateStorefront.raw).not.toContain(API_KEY);
    // A storefront credential holding the admin key cannot be put on a scope that has the admin pair either.
    const other = await api(w.h, w.owner, 'POST', '/credentials', { name: 'dup', key: API_KEY });
    expect(other.status, other.raw).toBe(201);
    const swap = await api(w.h, w.admin, 'PATCH', `/scopes/${w.scopeId}`, { credentialId: other.body['id'] });
    expect(swap.status, swap.raw).toBe(400);
    expect(swap.raw).toMatch(sameKeyText);
  });
});
