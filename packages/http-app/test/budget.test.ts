// SPDX-License-Identifier: Apache-2.0
// The per-HTTP-request ceiling and the database queries of one request (ADR-0016): what the Workers plans count per
// invocation. Against the fake Live Search, in memory.
import { CORE_TOOLS } from '@livesearch-bridge/core';
import { afterEach, describe, expect, it } from 'vitest';
import { type Harness, makeHarness, text } from './harness.ts';

let h: Harness;
afterEach(() => h.close());

const call = (id: number, name: string, args: Record<string, unknown> = {}) => ({
  jsonrpc: '2.0',
  id,
  method: 'tools/call',
  params: { name, arguments: args },
});

const post = (token: string, body: unknown) =>
  h.request('/mcp/main', {
    method: 'POST',
    token,
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify(body),
  });

interface ToolResult {
  isError?: boolean;
  content?: Array<{ text?: string }>;
  structuredContent?: Record<string, unknown>;
}

async function results(res: Response): Promise<ToolResult[]> {
  const raw = await res.text();
  // A batch may answer as JSON or as a server-sent event stream; both carry the same messages.
  const parsed: unknown =
    raw.trimStart().startsWith('event:') || raw.trimStart().startsWith('data:')
      ? raw
          .split('\n')
          .filter((l) => l.startsWith('data:'))
          .flatMap((l) => JSON.parse(l.slice(5)) as unknown)
      : JSON.parse(raw);
  const body = (Array.isArray(parsed) ? parsed : [parsed]) as Array<{ id: number; result: ToolResult }>;
  return body.sort((a, b) => a.id - b.id).map((m) => m.result);
}

const search = (i: number) => call(i, 'search_products', { phrase: 'tent', limit: 1 });

describe('request ceiling', () => {
  it('hides tools whose declared cost is above it, and whoami names them', async () => {
    h = await makeHarness({ requestBudget: 5 });
    const token = await h.addUser('u1');
    await h.addWorkspace('main', 'u1');
    const client = await h.connect('main', token);
    const offered = (await client.listTools()).tools.map((t) => t.name);
    const hidden = // Admin tools are absent without an admin credential (reported as hiddenWithoutAdmin), never "hidden by budget".
      CORE_TOOLS.filter((t) => t.group !== 'admin' && t.group !== 'writes' && t.cost > 5)
        .map((t) => t.name)
        .sort();
    expect(hidden.length).toBeGreaterThan(0);
    for (const name of hidden) expect(offered).not.toContain(name);
    expect(offered).toContain('search_products');
    const who = (await client.callTool({ name: 'whoami', arguments: { probe: false } })) as ToolResult;
    expect(who.structuredContent?.['hiddenByBudget']).toEqual(hidden);
    expect(who.structuredContent?.['callBudget']).toBe(5);
    expect(text(who)).toContain(hidden[0] as string);
    // A hidden tool is not callable either.
    const refused = await client
      .callTool({ name: 'check_search_queries', arguments: { queries: [] } })
      .catch((e: unknown) => e);
    expect(refused instanceof Error || (refused as ToolResult).isError === true).toBe(true);
  });

  it('offers everything and names nothing without a ceiling', async () => {
    h = await makeHarness();
    const token = await h.addUser('u1');
    await h.addWorkspace('main', 'u1');
    const client = await h.connect('main', token);
    const who = (await client.callTool({ name: 'whoami', arguments: { probe: false } })) as ToolResult;
    expect(who.structuredContent?.['hiddenByBudget']).toEqual([]);
  });

  it('whoami also names what a small workspace budget hides (generic, not only on Workers)', async () => {
    h = await makeHarness();
    const token = await h.addUser('u1');
    await h.addWorkspace('main', 'u1', { callBudget: 4 });
    const client = await h.connect('main', token);
    const who = (await client.callTool({ name: 'whoami', arguments: { probe: false } })) as ToolResult;
    const expected = CORE_TOOLS.filter((t) => t.group !== 'admin' && t.group !== 'writes' && t.cost > 4)
      .map((t) => t.name)
      .sort();
    expect(who.structuredContent?.['hiddenByBudget']).toEqual(expected);
  });

  it('shares the ceiling across a batch: the calls beyond it fail with LB_BUDGET_EXHAUSTED and a hint', async () => {
    h = await makeHarness({ requestBudget: 5 });
    const token = await h.addUser('u1');
    await h.addWorkspace('main', 'u1');
    const before = h.fake.requests.length;
    const out = await results(
      await post(
        token,
        Array.from({ length: 8 }, (_, i) => search(i + 1)),
      ),
    );
    const failed = out.filter((r) => r.isError === true);
    expect(h.fake.requests.length - before).toBe(5);
    expect(out.length - failed.length).toBe(5);
    expect(failed).toHaveLength(3);
    const message = failed[0]?.content?.[0]?.text ?? '';
    expect(message).toContain('LB_BUDGET_EXHAUSTED');
    expect(message).toContain('HTTP request reached its limit of 5');
    expect(message).toContain('separate request');
    // The ceiling is per HTTP request: the next request starts afresh.
    const again = await results(await post(token, [search(1)]));
    expect(again[0]?.isError).not.toBe(true);
  });

  it('counts only admitted attempts in the audit rows and the day total, not those the ceiling refused', async () => {
    h = await makeHarness({ requestBudget: 5 });
    const token = await h.addUser('u1');
    await h.addWorkspace('main', 'u1');
    const out = await results(
      await post(
        token,
        Array.from({ length: 8 }, (_, i) => search(i + 1)),
      ),
    );
    expect(out.filter((r) => r.isError === true)).toHaveLength(3);
    const rows = await h.storage.queryAudit({ action: 'tool', limit: 50 });
    expect(rows).toHaveLength(8);
    expect(rows.reduce((n, r) => n + r.upstreamRequests, 0)).toBe(5);
    expect(rows.filter((r) => r.upstreamRequests === 0)).toHaveLength(3);
    const day = new Date(h.clock.now()).toISOString().slice(0, 10);
    expect((await h.storage.getUsage('ws_main', day)).upstreamRequests).toBe(5);
  });

  it('counts only admitted attempts when a daily quota refuses some', async () => {
    h = await makeHarness();
    const token = await h.addUser('u1');
    await h.addWorkspace('main', 'u1', { dailyQuota: 2 });
    const out = await results(
      await post(
        token,
        Array.from({ length: 4 }, (_, i) => search(i + 1)),
      ),
    );
    expect(out.filter((r) => r.isError === true)).toHaveLength(2);
    const rows = await h.storage.queryAudit({ action: 'tool', limit: 50 });
    expect(rows.reduce((n, r) => n + r.upstreamRequests, 0)).toBe(2);
  });

  it('has no ceiling on serve: a batch is limited by the call budgets only', async () => {
    h = await makeHarness();
    const token = await h.addUser('u1');
    await h.addWorkspace('main', 'u1');
    const out = await results(
      await post(
        token,
        Array.from({ length: 8 }, (_, i) => search(i + 1)),
      ),
    );
    expect(out.every((r) => r.isError !== true)).toBe(true);
  });
});

describe('database queries of one request', () => {
  it('a batch of calls costs the auth lookup, the access lookup and one query per call', async () => {
    h = await makeHarness({ requestBudget: 30 });
    const token = await h.addUser('u1');
    await h.addWorkspace('main', 'u1');
    const before = h.queries();
    const calls = Array.from({ length: 10 }, (_, i) => search(i + 1));
    const res = await post(token, calls);
    expect(res.status).toBe(200);
    await results(res);
    // token lookup, last-used update, access lookup, then one audit-and-usage batch per call: attempts are free
    // without a quota.
    await expect.poll(() => h.queries() - before).toBe(3 + 10);
    const usage = await h.storage.getUsage('ws_main', new Date(h.clock.now()).toISOString().slice(0, 10));
    expect(usage.calls).toBe(10);
    expect(usage.upstreamRequests).toBe(h.fake.requests.length);
  });

  it('with a daily quota every attempt is one more query, and a refusal reads the total once per request', async () => {
    h = await makeHarness({ requestBudget: 30 });
    const token = await h.addUser('u1');
    await h.addWorkspace('main', 'u1', { dailyQuota: 4 });
    const before = h.queries();
    const out = await results(
      await post(
        token,
        Array.from({ length: 10 }, (_, i) => search(i + 1)),
      ),
    );
    expect(out.filter((r) => r.isError !== true)).toHaveLength(4);
    expect(h.fake.requests.length).toBe(4);
    // 3 fixed + 10 calls + 4 admitted attempts + the refused take(s) that raced the first refusal + 1 read of the
    // total. At most one query per attempt otherwise: 6 attempts were refused, so never more than 3 + 10 + 4 + 6 + 1.
    await expect.poll(() => h.queries() - before).toBeGreaterThanOrEqual(3 + 10 + 4 + 1 + 1);
    expect(h.queries() - before).toBeLessThanOrEqual(3 + 10 + 4 + 6 + 1);
    const usage = await h.storage.getUsage('ws_main', new Date(h.clock.now()).toISOString().slice(0, 10));
    expect(usage.upstreamRequests).toBe(4);
    expect(usage.calls).toBe(10);
  });

  it('the Free-sized ceiling keeps a worst-case request under 50 queries', async () => {
    h = await makeHarness({ requestBudget: 30 });
    const token = await h.addUser('u1');
    await h.addWorkspace('main', 'u1', { dailyQuota: 100_000 });
    const before = h.queries();
    // Ten calls that together would need far more than 30 upstream requests.
    const out = await results(
      await post(
        token,
        Array.from({ length: 10 }, (_, i) => call(i + 1, 'get_facets', { phrase: 'tent' })),
      ),
    );
    expect(out).toHaveLength(10);
    await expect.poll(() => h.queries() - before).toBeLessThanOrEqual(50);
    expect(h.fake.requests.length).toBeLessThanOrEqual(30);
  });
});

describe('response cache size (set by the host)', () => {
  const repeat = async (): Promise<number> => {
    const token = await h.addUser('u1');
    await h.addWorkspace('main', 'u1');
    const client = await h.connect('main', token);
    const before = h.fake.requests.length;
    for (let i = 0; i < 2; i++)
      await client.callTool({ name: 'search_products', arguments: { phrase: 'tent' } });
    return h.fake.requests.length - before;
  };

  it('caches with the default size', async () => {
    h = await makeHarness({ cache: true });
    expect(await repeat()).toBe(1);
  });

  it('a host that passes a tiny size gets no caching of large responses', async () => {
    h = await makeHarness({ cache: true, cacheMaxBytes: 16 });
    expect(await repeat()).toBe(2);
  });
});
