// SPDX-License-Identifier: Apache-2.0
// The built Worker bundle in Miniflare (workerd, no nodejs_compat) with D1 and the fake Live Search (ADR-0016).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FAKE_API_KEY, FAKE_ENVIRONMENT_ID, FAKE_STORE } from '../../../packages/core/test/harness/index.ts';
import { randomSecret, removeBundle, startWorker, type WorkerHarness } from './harness.ts';

afterAll(removeBundle);

const textOf = (result: unknown): string =>
  ((result as { content: Array<{ text: string }> }).content[0] as { text: string }).text;

describe('worker: health and boot failures', () => {
  let w: WorkerHarness;
  beforeAll(async () => {
    w = await startWorker();
  });
  afterAll(() => w.close());

  it('answers /healthz and /readyz, with the fixed headers', async () => {
    const health = await w.request('/healthz');
    expect(health.status).toBe(200);
    expect(health.headers.get('x-content-type-options')).toBe('nosniff');
    expect(health.headers.get('x-request-id')).toMatch(/^[0-9a-f-]{36}$/);
    const ready = await w.json('/readyz');
    expect(ready).toEqual({ status: 200, body: { status: 'ok' } });
  });

  it('answers 404 and the generic 401 like serve does', async () => {
    expect((await w.request('/nope')).status).toBe(404);
    expect((await w.request('/mcp/default', { method: 'POST' })).status).toBe(401);
    expect((await w.request('/admin/v1/me')).status).toBe(401);
  });

  it('has no bootstrap route without a secret', async () => {
    const res = await w.request('/admin/v1/bootstrap', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ owner: { name: 'Someone' } }),
    });
    expect(res.status).toBe(401);
  });
});

describe('worker: a boot that fails answers 503 with Retry-After and never shows the cause', () => {
  it.each([
    ['a master key that is not a key', { LB_MASTER_KEY: 'this-is-not-a-valid-key-canary-7f3a' }],
    ['an unknown LB_ setting', { LB_NOT_A_SETTING: 'canary-value-91c2' }],
    [
      'a bootstrap secret that is too short',
      { LB_BOOTSTRAP_SECRET: `short-${crypto.randomUUID().slice(0, 8)}` },
    ],
    ['a value above the plan preset', { LB_CALL_BUDGET: '21' }],
  ])('%s', async (_label, vars) => {
    const w = await startWorker(vars);
    try {
      const first = await w.request('/healthz');
      expect(first.status).toBe(503);
      expect(Number(first.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
      const text = await first.text();
      expect(JSON.parse(text).error.code).toBe('unavailable');
      for (const canary of Object.values(vars)) expect(text).not.toContain(canary);
      expect(text).not.toContain(w.vars['LB_MASTER_KEY'] as string);
      // The next request inside the backoff is refused without a new attempt.
      const second = await w.request('/readyz');
      expect(second.status).toBe(503);
      expect(second.headers.get('retry-after')).not.toBeNull();
    } finally {
      await w.close();
    }
  });
});

describe('worker: bootstrap, admin API and MCP end to end', () => {
  const SECRET = randomSecret();
  let w: WorkerHarness;
  let admin = '';
  let mcp = '';
  beforeAll(async () => {
    w = await startWorker({ LB_BOOTSTRAP_SECRET: SECRET });
  });
  afterAll(() => w.close());

  const bootstrap = (secret: string | undefined, body: unknown = { owner: { name: 'Owner' } }) =>
    w.json<{ adminToken: { token: string }; mcpToken: { token: string } }>('/admin/v1/bootstrap', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(secret === undefined ? {} : { 'lb-bootstrap-secret': secret }),
      },
      body: JSON.stringify(body),
    });
  const send = (path: string, method: string, body?: unknown) =>
    w.json<Record<string, unknown>>(path, {
      method,
      token: admin,
      headers: { 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  it('refuses a wrong secret, then creates the owner once', async () => {
    expect((await bootstrap('wrong')).status).toBe(401);
    expect((await bootstrap(undefined)).status).toBe(401);
    const ok = await bootstrap(SECRET, { owner: { name: 'Owner', email: 'owner@example.com' } });
    expect(ok.status).toBe(201);
    admin = ok.body.adminToken.token;
    mcp = ok.body.mcpToken.token;
    expect(admin).toMatch(/^lbt_/);
    const again = await bootstrap(SECRET);
    expect(again.status).toBe(409);
    expect(JSON.stringify(again.body)).not.toContain(admin);
    expect((await send('/admin/v1/me', 'GET')).status).toBe(200);
  });

  it('configures a workspace through the admin API', async () => {
    const credential = await send('/admin/v1/credentials', 'POST', { name: 'north', key: FAKE_API_KEY });
    expect(credential.status).toBe(201);
    const scope = await send('/admin/v1/scopes', 'POST', {
      name: 'north-scope',
      credentialId: credential.body['id'],
      config: {
        api: 'catalog-service',
        environment: 'production',
        environmentId: FAKE_ENVIRONMENT_ID,
        ...FAKE_STORE,
        customerGroup: '0',
      },
    });
    expect(scope.status).toBe(201);
    const workspaces = await send('/admin/v1/workspaces', 'GET');
    const workspace = (workspaces.body['items'] as Array<{ id: string; name: string }>).find(
      (x) => x.name === 'default',
    );
    expect(workspace).toBeDefined();
    const set = await send(`/admin/v1/workspaces/${workspace?.id}/scopes`, 'PUT', {
      scopes: ['north-scope'],
    });
    expect(set.status).toBe(200);
  });

  it('answers MCP calls with the upstream going through the fake, and audits them by name', async () => {
    const client = await w.connect('default', mcp);
    const who = textOf(await client.callTool({ name: 'whoami', arguments: {} }));
    expect(who).toContain('north-scope');
    expect(who).not.toContain(FAKE_API_KEY);

    const before = w.fake.requests.length;
    const found = textOf(await client.callTool({ name: 'search_products', arguments: { phrase: 'tent' } }));
    expect(found.toLowerCase()).toContain('tent');
    const upstream = w.fake.requests.slice(before);
    expect(upstream.length).toBeGreaterThan(0);
    expect(upstream.every((r) => r.headers['x-api-key'] === FAKE_API_KEY)).toBe(true);

    const audit = await send('/admin/v1/audit?limit=50', 'GET');
    const rows = audit.body['items'] as Array<{ name: string; argNames: string[] }>;
    expect(rows.find((r) => r.name === 'search_products')?.argNames).toEqual(['phrase']);
    expect(JSON.stringify(audit.body)).not.toContain('"tent"');
  });
});
