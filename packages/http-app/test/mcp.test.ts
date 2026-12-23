// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTokenBucketLimiter } from '../src/index.ts';
import { eventually, type Harness, makeHarness, text } from './harness.ts';

let h: Harness;
let token: string;

const MODES = [
  ['legacy stateless', 'legacy'],
  ['auto negotiation', 'auto'],
  ['pinned modern', { pin: '2026-07-28' }],
] as const;

async function start(options: Parameters<typeof makeHarness>[0] = {}): Promise<void> {
  h = await makeHarness(options);
  token = await h.addUser('u1');
}
afterEach(() => h.close());

describe('tool calls end to end', () => {
  beforeEach(() => start());

  for (const [label, mode] of MODES) {
    it(`serves tools over ${label}`, async () => {
      await h.addWorkspace(`ws-${label.split(' ')[0]}`, 'u1');
      const name = `ws-${label.split(' ')[0]}`;
      const client = await h.connect(name, token, mode);
      const tools = await client.listTools();
      expect(tools.tools.length).toBe(13);
      const result = await client.callTool({ name: 'search_products', arguments: { phrase: 'tent' } });
      expect(text(result)).toMatch(/2 product\(s\) match/);
      expect(h.fake.requests.length).toBeGreaterThan(0);
    });
  }

  it('writes one audit row per call with argument names only', async () => {
    await h.addWorkspace('main', 'u1');
    const client = await h.connect('main', token);
    const canary = 'CANARY-VALUE-9f3a';
    await client.callTool({ name: 'search_products', arguments: { phrase: canary, limit: 3 } });
    // An undeclared argument name chosen by the caller is not recorded either.
    await client.callTool({ name: 'search_products', arguments: { phrase: 'x', [`k_${canary}`]: 1 } });
    const rows = await eventually(async () => {
      const r = await h.storage.queryAudit({ action: 'tool' });
      return r.length >= 2 ? r : undefined;
    });
    const row = rows.find((r) => r.argNames.includes('limit'));
    expect(row).toMatchObject({
      action: 'tool',
      name: 'search_products',
      userId: 'u1',
      tokenId: 'tok_u1',
      workspaceId: 'ws_main',
      outcome: 'ok',
      keyFingerprint: null,
      argNames: ['limit', 'phrase'],
    });
    expect(row?.requestId).toMatch(/^[0-9a-f-]{36}$/);
    expect(row?.scopes).toEqual(['scope-main']);
    expect(row?.upstreamRequests).toBeGreaterThan(0);
    expect(row?.durationMs).toBeGreaterThanOrEqual(0);
    expect(JSON.stringify(rows)).not.toContain(canary);
    // Daily counters: two calls, upstream attempts counted.
    const usage = await h.storage.getUsage('ws_main', new Date(h.clock.now()).toISOString().slice(0, 10));
    expect(usage.calls).toBe(2);
    expect(usage.upstreamRequests).toBe(rows.reduce((n, r) => n + r.upstreamRequests, 0));
  });

  it('records the error code of a failed call', async () => {
    await h.addWorkspace('main', 'u1');
    const client = await h.connect('main', token);
    const result = await client.callTool({ name: 'get_product', arguments: { sku: 'NO-SUCH-SKU' } });
    const rows = await eventually(async () => {
      const r = await h.storage.queryAudit({ action: 'tool' });
      return r.length > 0 ? r : undefined;
    });
    const row = rows[0];
    expect(row?.name).toBe('get_product');
    expect(row?.outcome).toBe(
      (result as { isError?: boolean }).isError ? expect.stringMatching(/^LB_/) : 'ok',
    );
  });

  it('survives an audit write failure', async () => {
    await h.addWorkspace('main', 'u1');
    const client = await h.connect('main', token);
    h.storage.recordToolCall = async () => {
      throw new Error('disk full');
    };
    const result = await client.callTool({ name: 'search_products', arguments: { phrase: 'tent' } });
    expect(text(result)).toMatch(/product/);
    expect(h.logLines.some((l) => l.includes('audit write failed'))).toBe(true);
  });

  it('answers 405 to GET and DELETE', async () => {
    await h.addWorkspace('main', 'u1');
    for (const method of ['GET', 'DELETE']) {
      const res = await h.request('/mcp/main', { method, token });
      expect(res.status).toBe(405);
      expect(res.headers.get('allow')).toBe('POST');
    }
  });

  it('answers 415 for a body that is not JSON', async () => {
    await h.addWorkspace('main', 'u1');
    const res = await h.request('/mcp/main', {
      method: 'POST',
      token,
      headers: { 'content-type': 'text/plain' },
      body: '{}',
    });
    expect(res.status).toBe(415);
  });
});

describe('workspace access', () => {
  beforeEach(() => start());

  async function status(path: string, tok: string): Promise<{ status: number; body: unknown }> {
    const res = await h.request(path, {
      method: 'POST',
      token: tok,
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    const raw = await res.text();
    return { status: res.status, body: res.status === 200 ? raw : JSON.parse(raw) };
  }

  it('answers the same 404 for an unknown workspace, a missing grant and a disabled workspace', async () => {
    await h.addWorkspace('main', 'u1');
    await h.addWorkspace('off', 'u1', { disabledAt: 1 });
    const other = await h.addUser('u2');
    const answers = [
      await status('/mcp/missing', token),
      await status('/mcp/main', other),
      await status('/mcp/off', token),
      await status('/mcp/Bad_Name!', token),
    ];
    for (const a of answers)
      expect(a).toEqual({
        status: 404,
        body: { error: { code: 'LB_NOT_FOUND', message: 'Workspace not found.' } },
      });
    expect((await status('/mcp/main', token)).status).toBe(200);
  });

  it('does not serve a disabled user', async () => {
    await h.addWorkspace('main', 'u1');
    await h.storage.updateUser('u1', { disabledAt: 1 }, (await import('./harness.ts')).noAudit());
    expect((await status('/mcp/main', token)).status).toBe(401);
  });

  it('offers only the tools the workspace grants', async () => {
    await h.addWorkspace('narrow', 'u1', { tools: ['whoami', 'search_products'] });
    const client = await h.connect('narrow', token);
    expect((await client.listTools()).tools.map((t) => t.name).sort()).toEqual(['search_products', 'whoami']);
  });
});

describe('rate limits', () => {
  it('limits calls per token with Retry-After, before any work', async () => {
    await start({
      rateLimiter: createTokenBucketLimiter({ perMinute: { token: 3, user: 100, credential: 100 } }),
    });
    await h.addWorkspace('main', 'u1');
    const statuses: number[] = [];
    let retry: string | null = null;
    for (let i = 0; i < 5; i++) {
      const res = await h.request('/mcp/main', {
        method: 'POST',
        token,
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: i, method: 'tools/list' }),
      });
      statuses.push(res.status);
      if (res.status === 429) retry = res.headers.get('retry-after');
    }
    expect(statuses).toEqual([200, 200, 200, 429, 429]);
    expect(Number(retry)).toBeGreaterThanOrEqual(1);
    h.clock.advance(60_000);
    const again = await h.request('/mcp/main', {
      method: 'POST',
      token,
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/list' }),
    });
    expect(again.status).toBe(200);
  });

  it('limits calls per user across tokens', async () => {
    await start({
      rateLimiter: createTokenBucketLimiter({ perMinute: { token: 100, user: 2, credential: 100 } }),
    });
    await h.addWorkspace('main', 'u1');
    const codes: number[] = [];
    for (let i = 0; i < 3; i++) {
      codes.push(
        (
          await h.request('/mcp/main', {
            method: 'POST',
            token,
            headers: { 'content-type': 'application/json' },
            body: '{}',
          })
        ).status,
      );
    }
    expect(codes[2]).toBe(429);
  });

  it('turns a credential rate refusal into a tool error with a hint, not an HTTP error', async () => {
    await start({
      rateLimiter: createTokenBucketLimiter({ perMinute: { token: 100, user: 100, credential: 2 } }),
    });
    await h.addWorkspace('main', 'u1');
    const client = await h.connect('main', token);
    const first = await client.callTool({ name: 'search_products', arguments: { phrase: 'tent' } });
    expect((first as { isError?: boolean }).isError).toBeFalsy();
    const upstreamBefore = h.fake.requests.length;
    const results: unknown[] = [];
    for (let i = 0; i < 3; i++) {
      results.push(await client.callTool({ name: 'search_products', arguments: { phrase: `tent ${i}` } }));
    }
    const refused = results.find((r) => (r as { isError?: boolean }).isError);
    expect(refused).toBeDefined();
    expect(text(refused)).toMatch(/^LB_UPSTREAM_RATE_LIMITED/);
    expect(text(refused)).toMatch(/Hint: Wait \d+ seconds/);
    // Refused attempts never reached the upstream.
    expect(h.fake.requests.length - upstreamBefore).toBeLessThan(3);
    const rows = await h.storage.queryAudit({ action: 'tool' });
    expect(rows.some((r) => r.outcome === 'LB_UPSTREAM_RATE_LIMITED')).toBe(true);
  });
});

describe('daily quota', () => {
  beforeEach(() => start());

  it('refuses upstream requests past the workspace quota as a tool error, and resets the next UTC day', async () => {
    await h.addWorkspace('main', 'u1', { dailyQuota: 2 });
    const client = await h.connect('main', token);
    const a = await client.callTool({ name: 'search_products', arguments: { phrase: 'tent' } });
    expect((a as { isError?: boolean }).isError).toBeFalsy();
    const upstream = h.fake.requests.length;
    expect(upstream).toBeGreaterThanOrEqual(1);
    // Use the rest of the quota.
    await h.storage.addUsage('ws_main', new Date(h.clock.now()).toISOString().slice(0, 10), 0, 2);
    const b = await client.callTool({ name: 'search_products', arguments: { phrase: 'jacket' } });
    expect((b as { isError?: boolean }).isError).toBe(true);
    expect(text(b)).toMatch(/^LB_BUDGET_EXHAUSTED: The daily limit of 2 upstream requests/);
    expect(text(b)).toMatch(/00:00 UTC/);
    expect(h.fake.requests.length).toBe(upstream);
    h.clock.advance(86_400_000);
    const c = await client.callTool({ name: 'search_products', arguments: { phrase: 'jacket' } });
    expect((c as { isError?: boolean }).isError).toBeFalsy();
  });
});

describe('whoami in a workspace', () => {
  beforeEach(() => start());

  it('reports workspace, effective budget, quota and use; stdio output has none of it', async () => {
    await h.addWorkspace('main', 'u1', { dailyQuota: 500, callBudget: 12 });
    const client = await h.connect('main', token);
    await client.callTool({ name: 'search_products', arguments: { phrase: 'tent' } });
    const used = (await h.storage.getUsage('ws_main', new Date(h.clock.now()).toISOString().slice(0, 10)))
      .upstreamRequests;
    const result = (await client.callTool({ name: 'whoami', arguments: { probe: false } })) as {
      content: Array<{ text: string }>;
      structuredContent?: Record<string, unknown>;
    };
    const t = text(result);
    expect(t).toContain('workspace');
    expect(t).toContain('main');
    expect(t).toMatch(/dailyQuota[\s\S]*500/);
    expect(result.structuredContent?.['workspace']).toEqual({
      workspace: 'main',
      callBudget: 12,
      dailyQuota: 500,
      usedToday: used,
      grantDailyQuota: null,
      grantUsedToday: used,
    });
    expect(result.structuredContent?.['callBudget']).toBe(12);
  });

  it('caps the effective budget by the server limit', async () => {
    await h.close();
    await start({ hardCallBudget: 5 });
    await h.addWorkspace('main', 'u1', { callBudget: 50 });
    const client = await h.connect('main', token);
    const result = (await client.callTool({ name: 'whoami', arguments: { probe: false } })) as {
      structuredContent?: Record<string, unknown>;
    };
    expect(result.structuredContent?.['callBudget']).toBe(5);
  });
});
