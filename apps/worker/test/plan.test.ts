// SPDX-License-Identifier: Apache-2.0
// Plan presets and the per-request budget (ADR-0016, P4-03): the arithmetic that keeps one HTTP request inside the
// platform's per-invocation limits, and the behaviour at the ceiling, against a real D1 database (Miniflare) and the
// fake Live Search. Boot runs in Node here; the built bundle in workerd is covered by worker.e2e.test.ts.
import { CORE_TOOLS } from '@livesearch-bridge/core';
import type { D1DatabaseLike, D1PreparedStatementLike } from '@livesearch-bridge/storage-d1';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  FAKE_API_KEY,
  FAKE_ENVIRONMENT_ID,
  FAKE_STORE,
  FakeLiveSearch,
} from '../../../packages/core/test/harness/index.ts';
import { boot } from '../src/boot.ts';
import { loadWorkerConfig } from '../src/config.ts';
import { MAX_CALLS_PER_REQUEST, PLAN_PRESETS, worstCaseD1Queries } from '../src/plan.ts';
import { randomKey, randomSecret } from './keys.ts';

describe('presets', () => {
  it.each(['free', 'paid'] as const)('%s: one request stays within D1 queries and subrequests', (name) => {
    const plan = PLAN_PRESETS[name];
    expect(worstCaseD1Queries(plan)).toBeLessThanOrEqual(plan.d1QueriesPerInvocation);
    expect(plan.upstreamRequestsPerHttpRequest).toBeLessThanOrEqual(plan.subrequestsPerInvocation);
    expect(plan.callBudget).toBeLessThanOrEqual(plan.upstreamRequestsPerHttpRequest);
  });

  it('free fits the 50 D1 queries (the arithmetic of ADR-0016)', () => {
    // token lookup + last-used + access (3), whoami usage (1), 10 calls, the monitor list and 6 histories (7), 28
    // attempts under a quota, 1 refusal read.
    expect(worstCaseD1Queries(PLAN_PRESETS.free)).toBe(3 + 1 + MAX_CALLS_PER_REQUEST + 7 + 28 + 1);
    expect(worstCaseD1Queries(PLAN_PRESETS.free)).toBeLessThanOrEqual(50);
  });

  it('Free hides exactly the tools whose CPU cost cannot fit 10 ms: two default tools and one admin tool; every other tool fits', () => {
    const free = PLAN_PRESETS.free;
    const ceiling = Math.min(free.callBudget, free.upstreamRequestsPerHttpRequest);
    const hidden = CORE_TOOLS.filter((t) => t.cost > ceiling);
    // Default catalogue: what a caller without the admin group sees hidden.
    expect(
      hidden
        .filter((t) => t.group !== 'admin')
        .map((t) => t.name)
        .sort(),
    ).toEqual(['check_search_queries', 'diagnose_product_visibility']);
    // Admin tier (ADR-0020): only the rule list, which reads one page of every rule kind, cannot fit.
    expect(
      hidden
        .filter((t) => t.group === 'admin')
        .map((t) => t.name)
        .sort(),
    ).toEqual(['list_merchandising_rules']);
    // The composites that stay: scan_listing_quality cost 6 and diagnose_facet 8 (its admin reads included).
    for (const name of ['scan_listing_quality', 'diagnose_facet']) {
      expect(CORE_TOOLS.find((t) => t.name === name)?.cost, name).toBeLessThanOrEqual(ceiling);
    }
    // Paid hides none.
    const paid = PLAN_PRESETS.paid;
    expect(
      CORE_TOOLS.filter((t) => t.cost > Math.min(paid.callBudget, paid.upstreamRequestsPerHttpRequest)),
    ).toEqual([]);
  });

  it('the configuration never exceeds the preset', () => {
    const base = { LB_MASTER_KEY: randomKey() };
    const free = loadWorkerConfig(base);
    expect(free.limits.callBudget).toBe(8);
    expect(free.plan.upstreamRequestsPerHttpRequest).toBe(28);
    expect(() => loadWorkerConfig({ ...base, LB_CALL_BUDGET: '9' })).toThrow();
    expect(() => loadWorkerConfig({ ...base, LB_CONCURRENCY: '5' })).toThrow();
    expect(() => loadWorkerConfig({ ...base, LB_LIMITS_TIMEOUT_MS: '15001' })).toThrow();
    const paid = loadWorkerConfig({ ...base, LB_PLAN: 'paid' });
    expect(paid.limits.callBudget).toBe(100);
    expect(paid.concurrency).toBe(5);
    expect(() => loadWorkerConfig({ ...base, LB_PLAN: 'paid', LB_CALL_BUDGET: '101' })).toThrow();
  });
});

type Counted = D1PreparedStatementLike & { raw: D1PreparedStatementLike };

/** A D1 binding that counts queries the way D1 does: each statement is one, a batch is one. */
function counting(db: D1DatabaseLike): { db: D1DatabaseLike; count(): number } {
  let n = 0;
  const wrap = (s: D1PreparedStatementLike): Counted => ({
    raw: s,
    bind: (...v) => wrap(s.bind(...v)),
    run: <T>() => s.run<T>().finally(() => n++),
  });
  return {
    db: {
      prepare: (q) => wrap(db.prepare(q)),
      batch: <T>(statements: D1PreparedStatementLike[]) =>
        db.batch<T>(statements.map((s) => (s as Counted).raw)).finally(() => n++),
    },
    count: () => n,
  };
}

/** Rate Limiting bindings that always admit: these tests are about budgets, not limits. */
const open = { limit: async () => ({ success: true }) };
const OPEN_LIMITS = {
  RATE_LIMIT_TOKEN: open,
  RATE_LIMIT_USER: open,
  RATE_LIMIT_CREDENTIAL: open,
  AUTH_FAILURES: open,
};

let mf: Miniflare;
let dbs = 0;
beforeAll(async () => {
  mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: 'export default { fetch() { return new Response("ok"); } }',
      compatibilityDate: '2026-12-01',
      d1Databases: Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`DB${i}`, `lb-plan-${i}`])),
    }),
  );
  await mf.ready;
}, 60_000);
afterAll(() => mf.dispose());

interface ToolResult {
  isError?: boolean;
  content?: Array<{ text?: string }>;
  structuredContent?: Record<string, unknown>;
}

async function world(vars: Record<string, string> = {}, quota?: number) {
  const fake = new FakeLiveSearch();
  const secret = randomSecret();
  const d1 = counting((await mf.getD1Database(`DB${dbs++}`)) as unknown as D1DatabaseLike);
  const { app } = await boot(
    {
      DB: d1.db,
      LB_MASTER_KEY: randomKey(),
      LB_BOOTSTRAP_SECRET: secret,
      ...OPEN_LIMITS,
      ...vars,
    } as never,
    { fetch: (url, init) => fake.fetch(url, init) },
  );
  const send = async (path: string, method: string, token: string | undefined, body?: unknown) => {
    return app.fetch(
      new Request(`http://worker.test${path}`, {
        method,
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
  };
  // The bootstrap secret travels in its own header.
  const res = await app.fetch(
    new Request('http://worker.test/admin/v1/bootstrap', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'lb-bootstrap-secret': secret },
      body: JSON.stringify({ owner: { name: 'Owner' } }),
    }),
  );
  const tokens = (await res.json()) as { adminToken: { token: string }; mcpToken: { token: string } };
  const admin = tokens.adminToken.token;
  const mcp = tokens.mcpToken.token;
  const json = async <T>(path: string, method: string, body?: unknown): Promise<T> =>
    (await (await send(path, method, admin, body)).json()) as T;
  const credential = await json<{ id: string }>('/admin/v1/credentials', 'POST', {
    name: 'north',
    key: FAKE_API_KEY,
  });
  await json('/admin/v1/scopes', 'POST', {
    name: 'north-scope',
    credentialId: credential.id,
    config: {
      api: 'catalog-service',
      environment: 'production',
      environmentId: FAKE_ENVIRONMENT_ID,
      ...FAKE_STORE,
      customerGroup: '0',
    },
  });
  const list = await json<{ items: Array<{ id: string; name: string }> }>('/admin/v1/workspaces', 'GET');
  const workspace = list.items.find((w) => w.name === 'default') as { id: string };
  await json(`/admin/v1/workspaces/${workspace.id}/scopes`, 'PUT', { scopes: ['north-scope'] });
  if (quota !== undefined) await json(`/admin/v1/workspaces/${workspace.id}`, 'PATCH', { dailyQuota: quota });

  const call = (id: number, name: string, args: Record<string, unknown> = {}) => ({
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: { name, arguments: args },
  });
  const batch = async (messages: unknown[]): Promise<ToolResult[]> => {
    const raw = await (await send('/mcp/default', 'POST', mcp, messages)).text();
    const parsed: unknown =
      raw.trimStart().startsWith('{') || raw.trimStart().startsWith('[')
        ? JSON.parse(raw)
        : raw
            .split('\n')
            .filter((l) => l.startsWith('data:'))
            .map((l) => JSON.parse(l.slice(5)) as unknown);
    const list = (Array.isArray(parsed) ? parsed : [parsed]).flat() as Array<{
      id: number;
      result: ToolResult;
    }>;
    return list.sort((a, b) => a.id - b.id).map((m) => m.result);
  };
  return { fake, d1, batch, call, send, mcp, json, workspaceId: workspace.id };
}

describe('the Free preset in a request', () => {
  it('ten calls of the hungriest Free tool fill the request ceiling, and queries stay under 50', async () => {
    const w = await world({ LB_PLAN: 'free' }, 1_000_000);
    const before = w.d1.count();
    const fakeBefore = w.fake.requests.length;
    const out = await w.batch(
      Array.from({ length: 10 }, (_, i) =>
        i === 9
          ? w.call(10, 'search_products', { phrase: 'tent' })
          : w.call(i + 1, 'compare_search_scopes', { phrase: 'tent', customer_groups: ['0', '1', '2'] }),
      ),
    );
    const upstream = w.fake.requests.length - fakeBefore;
    expect(upstream).toBe(28);
    // The hungriest tools Free offers fill the ceiling exactly; running past it is covered in http-app's budget test.
    expect(out.every((r) => r.isError !== true)).toBe(true);
    await expect.poll(() => w.d1.count() - before).toBeLessThanOrEqual(50);
    // 3 fixed + 10 calls + 28 attempts (a quota counts each) + at most one read of the total.
    expect(w.d1.count() - before).toBeLessThanOrEqual(worstCaseD1Queries(PLAN_PRESETS.free));
  });

  it('reads the monitors once for a batch, and one more time per history', async () => {
    const w = await world({ LB_PLAN: 'free' }, 1_000_000);
    const { monitor } = await w.json<{ monitor: { id: string } }>('/admin/v1/monitors', 'POST', {
      workspaceId: w.workspaceId,
      scope: 'north-scope',
      name: 'Top',
      interval: '1h',
      queries: [{ phrase: 'tent' }],
    });
    const before = w.d1.count();
    const out = await w.batch(
      Array.from({ length: 10 }, (_, i) =>
        i < 6
          ? w.call(i + 1, 'get_monitor_history', { id: monitor.id })
          : w.call(i + 1, 'compare_search_scopes', { phrase: 'tent', customer_groups: ['0', '1', '2'] }),
      ),
    );
    expect(out.every((r) => r.isError !== true)).toBe(true);
    // 3 fixed + 10 calls + the list and 6 histories + 12 attempts + at most one read of the total.
    await expect.poll(() => w.d1.count() - before).toBeGreaterThanOrEqual(3 + 10 + 7 + 12 - 1);
    expect(w.d1.count() - before).toBeLessThanOrEqual(3 + 10 + 7 + 12 + 1);
  });

  it('without a quota the attempts cost no query at all', async () => {
    const w = await world({ LB_PLAN: 'free' });
    const before = w.d1.count();
    await w.batch(Array.from({ length: 10 }, (_, i) => w.call(i + 1, 'search_products', { phrase: 'tent' })));
    await expect.poll(() => w.d1.count() - before).toBe(3 + 10);
  });

  it('whoami on Free names the two tools its call budget hides; with a smaller call budget it names the ones that no longer fit', async () => {
    const free = await world({ LB_PLAN: 'free' });
    const [who] = await free.batch([free.call(1, 'whoami', { probe: false })]);
    expect(who?.structuredContent?.['hiddenByBudget']).toEqual([
      'check_search_queries',
      'diagnose_product_visibility',
    ]);
    expect(who?.structuredContent?.['callBudget']).toBe(8);
    expect(who?.content?.[0]?.text).toContain('check_search_queries');
    const listed = await (
      await free.send('/mcp/default', 'POST', free.mcp, { jsonrpc: '2.0', id: 2, method: 'tools/list' })
    ).text();
    expect(listed).not.toContain('check_search_queries');
    expect(listed).toContain('scan_listing_quality');

    const small = await world({ LB_PLAN: 'free', LB_CALL_BUDGET: '5' });
    const [few] = await small.batch([small.call(1, 'whoami', { probe: false })]);
    const expected = CORE_TOOLS.filter((t) => t.group !== 'admin' && t.group !== 'writes' && t.cost > 5)
      .map((t) => t.name)
      .sort();
    expect(few?.structuredContent?.['hiddenByBudget']).toEqual(expected);
    expect(few?.content?.[0]?.text).toContain(expected[0] as string);
  });
});
