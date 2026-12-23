// SPDX-License-Identifier: Apache-2.0
// Telemetry of the built Worker in Miniflare (ADR-0023): sent by each request's `waitUntil` to the configured
// collector, within the plan's subrequest limit, and never changing an answer.
import { afterAll, describe, expect, it } from 'vitest';
import { FakeCollector } from '../../../packages/core/test/harness/fake-collector.ts';
import { FAKE_API_KEY, FAKE_ENVIRONMENT_ID, FAKE_STORE } from '../../../packages/core/test/harness/index.ts';
import { loadWorkerConfig } from '../src/config.ts';
import { PLAN_PRESETS } from '../src/plan.ts';
import { randomKey, randomSecret, removeBundle, startWorker, type WorkerHarness } from './harness.ts';

afterAll(removeBundle);

const HOST = 'collector.test';

/** Bootstraps an owner and a workspace with one stored scope; returns an MCP client's token. */
async function configure(w: WorkerHarness, secret: string): Promise<string> {
  const boot = await w.json<{ adminToken: { token: string }; mcpToken: { token: string } }>(
    '/admin/v1/bootstrap',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'lb-bootstrap-secret': secret },
      body: JSON.stringify({ owner: { name: 'Owner' } }),
    },
  );
  const send = (path: string, method: string, body?: unknown) =>
    w.json<Record<string, unknown>>(path, {
      method,
      token: boot.body.adminToken.token,
      headers: { 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const credential = await send('/admin/v1/credentials', 'POST', { name: 'north', key: FAKE_API_KEY });
  await send('/admin/v1/scopes', 'POST', {
    name: 'zq-north-scope',
    credentialId: credential.body['id'],
    config: {
      api: 'catalog-service',
      environment: 'production',
      environmentId: FAKE_ENVIRONMENT_ID,
      ...FAKE_STORE,
      customerGroup: '0',
    },
  });
  const workspaces = await send('/admin/v1/workspaces', 'GET');
  const workspace = (workspaces.body['items'] as Array<{ id: string; name: string }>).find(
    (x) => x.name === 'default',
  );
  await send(`/admin/v1/workspaces/${workspace?.id}/scopes`, 'PUT', { scopes: ['zq-north-scope'] });
  return boot.body.mcpToken.token;
}

describe('worker telemetry', () => {
  it('is off without LB_OTLP_ENDPOINT, and refuses a bad endpoint', () => {
    const base = { LB_MASTER_KEY: randomKey() };
    expect(loadWorkerConfig(base).otlp).toBeUndefined();
    expect(() => loadWorkerConfig({ ...base, LB_OTLP_ENDPOINT: 'http://collector.example' })).toThrow(
      /LB_OTLP_ENDPOINT/,
    );
  });

  it('leaves room for the exports within the Free subrequest limit', () => {
    const { upstreamRequestsPerHttpRequest, subrequestsPerInvocation } = PLAN_PRESETS.free;
    // One export per signal.
    expect(upstreamRequestsPerHttpRequest + 3).toBeLessThan(subrequestsPerInvocation);
  });

  it('sends each call to the collector without module state or content', async () => {
    const collector = new FakeCollector();
    const secret = randomSecret();
    const w = await startWorker(
      {
        LB_BOOTSTRAP_SECRET: secret,
        LB_OTLP_ENDPOINT: `https://${HOST}`,
        LB_OTLP_HEADERS: 'authorization=Bearer zq-collector-token',
      },
      { collector: { host: HOST, fetch: collector.fetch } },
    );
    try {
      const token = await configure(w, secret);
      const client = await w.connect('default', token);
      for (const phrase of ['tent', 'jacket']) {
        await client.callTool({ name: 'search_products', arguments: { phrase } });
      }
      await expect.poll(() => collector.total('lb.tool.calls'), { timeout: 10_000 }).toBe(2);
      await expect
        .poll(() => collector.spans().filter((s) => s.name === 'tools/call search_products').length)
        .toBe(2);
      const span = collector.spans().find((s) => s.name === 'tools/call search_products');
      expect(collector.spans().some((s) => s.parentSpanId === span?.spanId)).toBe(true);
      expect(collector.requests[0]?.headers['authorization']).toBe('Bearer zq-collector-token');
      expect(collector.text()).toContain('"worker"');
      for (const canary of ['zq-', 'jacket', FAKE_API_KEY, FAKE_ENVIRONMENT_ID, token]) {
        expect(collector.text(), canary).not.toContain(canary);
      }
      expect(w.logLines.join('\n')).not.toContain('zq-collector-token');

      // A collector that refuses changes no answer.
      collector.status = 500;
      const after = await client.callTool({ name: 'search_products', arguments: { phrase: 'tent' } });
      expect(after.isError).not.toBe(true);
    } finally {
      await w.close();
    }
  }, 60_000);
});
