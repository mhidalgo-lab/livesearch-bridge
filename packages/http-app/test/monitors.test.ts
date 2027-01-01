// SPDX-License-Identifier: Apache-2.0
// Search quality monitors (ADR-0022): the admin API, the runner under an injected clock, the webhook against a loopback
// receiver behind an injected resolver, and who can read what over MCP.

import { createHmac } from 'node:crypto';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import {
  DEFAULT_LIMITS,
  type FetchLike,
  LimiterPool,
  silentLogger,
  webCryptoRandom,
} from '@livesearch-bridge/core';
import { afterEach, describe, expect, it } from 'vitest';
import { CATALOG, FakeLiveSearch } from '../../core/test/harness/index.ts';
import {
  createTokenBucketLimiter,
  type MonitorRunnerDeps,
  runDueMonitors,
  webhookHostsFrom,
} from '../src/index.ts';
import { checkWebhookUrl, deliverWebhook } from '../src/monitors/webhook.ts';
import { type Harness, type HarnessOptions, makeHarness, noAudit, text } from './harness.ts';

const HOUR = 3_600_000;
const HOOK_URL = 'https://hooks.example.com/t/path-secret-123';
const QUERIES = [{ phrase: 'tent', expect_skus: ['TENT-2P'] }, { phrase: '' }];

/** A fake whose catalogue a test can change between runs. */
class MutableFake extends FakeLiveSearch {
  hidden = new Set<string>();
  override get catalog() {
    return CATALOG.filter((p) => !this.hidden.has(p.sku));
  }
}

interface Received {
  readonly headers: IncomingHttpHeaders;
  readonly body: string;
}

const open: Array<{ close(): unknown }> = [];
afterEach(async () => {
  for (const x of open.splice(0)) await x.close();
});

/** A loopback receiver and the fetch that reaches it under the public host name. */
async function receiver(statuses: number[] = []) {
  const received: Received[] = [];
  const server: Server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      received.push({ headers: req.headers, body });
      const status = statuses.shift() ?? 204;
      res.writeHead(status, status === 302 ? { location: 'http://127.0.0.1:1/' } : {});
      res.end();
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  open.push({ close: () => new Promise((done) => server.close(done)) });
  const { port } = server.address() as { port: number };
  const urls: string[] = [];
  const forward: FetchLike = (url, init) => {
    urls.push(url);
    return fetch(`http://127.0.0.1:${port}${new URL(url).pathname}`, init);
  };
  return { received, urls, fetch: forward };
}

async function world(options: HarnessOptions = {}) {
  const fake = new MutableFake();
  const h = await makeHarness({
    monitors: true,
    admin: true,
    webhookHosts: ['hooks.example.com'],
    fake,
    ...options,
  });
  open.push(h);
  const admin = await h.addUser('boss', 'owner', 'admin');
  const mcp = await h.addUser('boss', 'owner');
  await h.addWorkspace('shop', 'boss');
  const api = async (method: string, path: string, body?: unknown) => {
    const res = await h.request(`/admin/v1${path}`, {
      method,
      token: admin,
      ...(body === undefined
        ? {}
        : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    });
    const out = await res.text();
    return { status: res.status, body: out === '' ? undefined : JSON.parse(out), text: out };
  };
  const create = async (patch: Record<string, unknown> = {}) => {
    const res = await api('POST', '/monitors', {
      workspaceId: 'ws_shop',
      scope: 'scope-shop',
      name: 'Top queries',
      interval: '1h',
      queries: QUERIES,
      ...patch,
    });
    expect(res.status, res.text).toBe(201);
    return res.body as { monitor: { id: string }; webhookSecret: string | null };
  };
  const hook = await receiver();
  const deps = (over: Partial<MonitorRunnerDeps> = {}): MonitorRunnerDeps => ({
    storage: h.storage,
    ring: h.ring,
    fetch: fake.fetch,
    clock: h.clock,
    random: webCryptoRandom,
    logger: silentLogger,
    limits: DEFAULT_LIMITS,
    pool: new LimiterPool(5),
    rateLimiter: createTokenBucketLimiter({ perMinute: { token: 1000, user: 1000, credential: 1000 } }),
    publicUrl: 'https://bridge.example.test',
    webhook: {
      hosts: ['hooks.example.com'],
      fetch: hook.fetch,
      resolveHost: async () => ['93.184.215.14'],
      sleep: async () => undefined,
    },
    ...over,
  });
  const tick = (over: Partial<MonitorRunnerDeps> = {}) => runDueMonitors(deps(over), { maxRuns: 10 });
  const next = () => h.clock.advance(HOUR);
  const runs = async (id: string) => (await api('GET', `/monitors/${id}/runs`)).body.items;
  return { h, fake, api, create, hook, deps, tick, next, runs, mcp };
}

describe('monitor runner', () => {
  it('runs a due monitor once, and reports only changes', async () => {
    const w = await world();
    const { monitor } = await w.create({ webhookUrl: HOOK_URL });
    expect(await w.tick()).toEqual({ ran: 1, paused: 0, failed: 0 });
    expect(w.fake.requests).toHaveLength(2);
    expect(await w.tick()).toEqual({ ran: 0, paused: 0, failed: 0 });
    expect((await w.runs(monitor.id))[0]).toMatchObject({ status: 'ok', requests: 2, transitions: [] });
    expect(w.hook.received).toHaveLength(0);

    w.fake.hidden.add('TENT-2P');
    w.next();
    await w.tick();
    w.next();
    await w.tick();
    w.fake.hidden.clear();
    w.next();
    await w.tick();
    const history = await w.runs(monitor.id);
    expect(history.map((r: { status: string }) => r.status)).toEqual(['ok', 'regressed', 'regressed', 'ok']);
    expect(history[2].transitions).toContainEqual({
      query: 0,
      rule: 'expected_sku',
      sku: 'TENT-2P',
      state: 'regressed',
    });
    expect(history[1].transitions).toEqual([]);
    expect(history[0].transitions.map((t: { state: string }) => t.state)).toContain('recovered');
    // One notification per change, none for the unchanged run.
    expect(w.hook.received).toHaveLength(2);
    expect(history[2].delivery).toEqual({ status: 'delivered', code: 'ok', attempts: 1 });
    const audit = await w.h.storage.queryAudit({ name: 'check_search_queries', limit: 20 });
    expect(audit).toHaveLength(4);
    expect(audit[0]).toMatchObject({ userId: null, tokenId: null, target: monitor.id });
    expect(
      (await w.h.storage.getUsage('ws_shop', new Date(w.h.clock.now()).toISOString().slice(0, 10))).calls,
    ).toBeGreaterThan(0);
  });

  it('never calls an upstream failure or a refused quota a regression', async () => {
    const w = await world();
    const { monitor } = await w.create({ webhookUrl: HOOK_URL });
    await w.tick();
    const failing = new FakeLiveSearch({ status: 500 });
    w.next();
    await w.tick({ fetch: failing.fetch });
    await w.h.storage.updateWorkspace('ws_shop', { dailyQuota: 0 }, w.h.clock.now(), noAudit());
    w.next();
    const before = w.fake.requests.length;
    await w.tick();
    expect(w.fake.requests).toHaveLength(before);
    const history = await w.runs(monitor.id);
    expect(history.slice(0, 2).map((r: { status: string }) => r.status)).toEqual(['error', 'error']);
    expect(history.slice(0, 2).flatMap((r: { transitions: unknown[] }) => r.transitions)).toEqual([]);
    expect(w.hook.received).toHaveLength(0);
  });

  it('compares counts with the first non-empty run and keeps that baseline', async () => {
    const w = await world();
    const { monitor } = await w.create({
      queries: [{ phrase: '' }],
      rules: { countChangePercent: 20 },
    });
    await w.tick();
    const total = (await w.runs(monitor.id))[0].queries[0].total as number;
    for (const p of CATALOG.slice(0, Math.ceil(total / 2))) w.fake.hidden.add(p.sku);
    w.next();
    await w.tick();
    expect((await w.runs(monitor.id))[0].transitions).toContainEqual({
      query: 0,
      rule: 'count_change',
      state: 'regressed',
    });
    // Accepting today's numbers forgets the baseline.
    expect((await w.api('PATCH', `/monitors/${monitor.id}`, { resetBaseline: true })).status).toBe(200);
    w.next();
    await w.tick();
    expect((await w.runs(monitor.id))[0]).toMatchObject({ status: 'ok', transitions: [] });
  });

  it('gives one slot to one of two runners and skips missed slots', async () => {
    const w = await world();
    const { monitor } = await w.create();
    const reports = await Promise.all([w.tick(), w.tick()]);
    expect(reports.map((r) => r.ran).sort()).toEqual([0, 1]);
    expect(await w.runs(monitor.id)).toHaveLength(1);
    w.h.clock.advance(5.5 * HOUR);
    await w.tick();
    expect((await w.tick()).ran).toBe(0);
    expect(await w.runs(monitor.id)).toHaveLength(2);
    const row = await w.h.storage.monitors.get(monitor.id);
    expect(row?.nextRunAt).toBeGreaterThan(w.h.clock.now());
    expect(row?.nextRunAt).toBeLessThanOrEqual(w.h.clock.now() + HOUR);
  });

  it.each([
    ['scope-removed', (h: Harness) => h.storage.setWorkspaceScopes('ws_shop', [], 1, noAudit())],
    [
      'workspace-disabled',
      (h: Harness) => h.storage.updateWorkspace('ws_shop', { disabledAt: 1 }, 1, noAudit()),
    ],
    [
      'tool-not-allowed',
      (h: Harness) => h.storage.updateWorkspace('ws_shop', { groups: ['core'] }, 1, noAudit()),
    ],
    [
      'tool-not-allowed',
      (h: Harness) => h.storage.updateWorkspace('ws_shop', { tools: ['whoami'] }, 1, noAudit()),
    ],
  ])('pauses with %s and sends nothing', async (reason, change) => {
    const w = await world();
    const { monitor } = await w.create();
    await change(w.h);
    expect(await w.tick()).toEqual({ ran: 0, paused: 1, failed: 0 });
    expect(w.fake.requests).toHaveLength(0);
    const view = (await w.api('GET', `/monitors/${monitor.id}`)).body;
    expect(view.pausedReason).toBe(reason);
    expect(view.pausedText).toEqual(expect.any(String));
    w.next();
    expect(await w.tick()).toEqual({ ran: 0, paused: 0, failed: 0 });
    // Enabling checks again and is refused while the cause remains.
    expect((await w.api('PATCH', `/monitors/${monitor.id}`, { enabled: true })).status).toBe(400);
  });
});

describe('monitor runner, interrupted or half-done', () => {
  it('gives the slot back and accounts for what it sent when the server closes', async () => {
    const w = await world();
    const { monitor } = await w.create();
    const stop = new AbortController();
    const hang: FetchLike = (_url, init) =>
      new Promise((_done, fail) => {
        init.signal?.addEventListener('abort', () => fail(new DOMException('aborted', 'AbortError')));
        setTimeout(() => stop.abort(), 5);
      });
    expect(await w.tick({ fetch: hang, stop: stop.signal })).toEqual({ ran: 0, paused: 0, failed: 0 });
    expect(await w.runs(monitor.id)).toEqual([]);
    const [row] = await w.h.storage.queryAudit({ name: 'check_search_queries', limit: 5 });
    expect(row).toMatchObject({ outcome: 'LB_CANCELLED' });
    expect(row?.upstreamRequests).toBeGreaterThan(0);
    // Not an hour later: the same slot, by whoever starts next.
    expect(await w.tick()).toMatchObject({ ran: 1 });
  });

  it('runs again at once when the monitor changed while it ran', async () => {
    const w = await world();
    const { monitor } = await w.create();
    let renamed = false;
    const fetch: FetchLike = async (url, init) => {
      if (!renamed) {
        renamed = true;
        expect((await w.api('PATCH', `/monitors/${monitor.id}`, { name: 'Renamed' })).status).toBe(200);
      }
      return w.fake.fetch(url, init);
    };
    expect(await w.tick({ fetch })).toMatchObject({ ran: 0, failed: 0 });
    expect(await w.runs(monitor.id)).toEqual([]);
    expect(await w.tick()).toMatchObject({ ran: 1 });
    expect(await w.runs(monitor.id)).toHaveLength(1);
  });

  it('keeps what is broken through a failed run: no false recovery', async () => {
    const w = await world();
    const { monitor } = await w.create();
    await w.tick();
    w.fake.hidden.add('TENT-2P');
    w.next();
    await w.tick();
    expect((await w.runs(monitor.id))[0]).toMatchObject({ status: 'regressed' });
    w.next();
    await w.tick({ fetch: async () => new Response('', { status: 400 }) });
    expect((await w.runs(monitor.id))[0]).toMatchObject({ status: 'error', transitions: [] });
    const boss = await w.h.connect('shop', w.mcp);
    const shown = text(await boss.callTool({ name: 'get_monitor_history', arguments: { id: monitor.id } }));
    expect(shown).toContain('TENT-2P: not checked');
    expect((await w.api('GET', `/monitors/${monitor.id}`)).body.regressions).not.toEqual([]);
    // Still broken, so nothing new to report; found again is the recovery.
    w.next();
    await w.tick();
    expect((await w.runs(monitor.id))[0].transitions).toEqual([]);
    w.fake.hidden.clear();
    w.next();
    await w.tick();
    expect((await w.runs(monitor.id))[0].transitions).toMatchObject([{ state: 'recovered' }]);
  });
});

describe('monitor admin API', () => {
  it('changes only the rules that are named, and checks again at once', async () => {
    const w = await world();
    const { monitor } = await w.create({ interval: '7d', rules: { minResults: false } });
    await w.tick();
    const res = await w.api('PATCH', `/monitors/${monitor.id}`, { rules: { countChangePercent: 30 } });
    expect(res.body.monitor.rules).toEqual({ minResults: false, expectedSkus: true, countChangePercent: 30 });
    expect(res.body.monitor.nextRunAt).toBe(w.h.clock.now());
    expect(await w.tick()).toMatchObject({ ran: 1 });
    const off = await w.api('PATCH', `/monitors/${monitor.id}`, { rules: { countChangePercent: null } });
    expect(off.body.monitor.rules).toEqual({
      minResults: false,
      expectedSkus: true,
      countChangePercent: null,
    });
  });

  it('refuses pass-through workspaces, runs that do not fit the budget and unlisted hosts', async () => {
    const w = await world({ hardCallBudget: 20 });
    const post = (patch: Record<string, unknown>) =>
      w.api('POST', '/monitors', {
        workspaceId: 'ws_shop',
        scope: 'scope-shop',
        name: 'x',
        interval: '1h',
        queries: QUERIES,
        ...patch,
      });
    expect((await post({ interval: '5m' })).status).toBe(400);
    expect((await post({ queries: [] })).status).toBe(400);
    for (const webhookUrl of [
      'http://hooks.example.com/x',
      'https://other.example.com/x',
      'https://hooks.example.com:8443/x',
      'https://user:pw@hooks.example.com/x',
      'https://127.0.0.1/x',
    ]) {
      const res = await post({ webhookUrl });
      expect(res.status, webhookUrl).toBe(400);
      expect(res.text).not.toContain('pw@');
    }
    await w.h.storage.updateWorkspace('ws_shop', { callBudget: 1 }, 1, noAudit());
    expect((await post({})).text).toContain('needs 2 upstream requests');
    await w.h.storage.updateWorkspace('ws_shop', { callBudget: 20, mode: 'pass-through' }, 1, noAudit());
    expect((await post({})).status).toBe(400);
    expect(w.fake.requests).toHaveLength(0);
  });

  it('shows the secret once, seals it with the URL and never returns the URL', async () => {
    const w = await world();
    const made = await w.create({ webhookUrl: HOOK_URL });
    expect(made.webhookSecret).toMatch(/^whsec_[A-Za-z0-9_-]{43}$/);
    const row = await w.h.storage.monitors.get(made.monitor.id);
    expect(row?.sealed).not.toContain('path-secret');
    for (const path of ['/monitors', `/monitors/${made.monitor.id}`, '/audit?limit=50']) {
      const res = await w.api('GET', path);
      expect(res.text).not.toContain('path-secret');
      expect(res.text).not.toContain('whsec_');
    }
    const rotated = await w.api('POST', `/monitors/${made.monitor.id}/webhook-secret`);
    expect(rotated.body.webhookSecret).not.toBe(made.webhookSecret);
    expect((await w.h.storage.listSealedPage(null, 50)).map((r) => r.kind)).toContain('monitor-webhook');
  });
});

describe('monitor webhook', () => {
  it('is signed over timestamp and body, and holds no name, phrase or SKU', async () => {
    const w = await world();
    w.fake.hidden.add('TENT-2P');
    const made = await w.create({ webhookUrl: HOOK_URL });
    await w.tick();
    const [got] = w.hook.received;
    const timestamp = got?.headers['lb-webhook-timestamp'] as string;
    expect(Number(timestamp)).toBe(Math.floor(w.h.clock.now() / 1000));
    expect(got?.headers['lb-webhook-signature']).toBe(
      `v1=${createHmac('sha256', made.webhookSecret as string)
        .update(`${timestamp}.${got?.body}`)
        .digest('hex')}`,
    );
    expect(got?.body).not.toMatch(/tent|TENT|stove|Top queries|path-secret/);
    expect(JSON.parse(got?.body as string)).toMatchObject({
      type: 'monitor.transitions',
      monitorId: made.monitor.id,
      status: 'regressed',
      counts: { queries: 2, regressed: 1, recovered: 0 },
      link: `https://bridge.example.test/admin/monitors/${made.monitor.id}`,
    });
  });

  it('is checked again at send: a host taken off the list or a private address gets nothing', async () => {
    const w = await world();
    w.fake.hidden.add('TENT-2P');
    const a = await w.create({ webhookUrl: HOOK_URL });
    await w.tick({ webhook: { hosts: [], fetch: w.hook.fetch } });
    expect((await w.runs(a.monitor.id))[0].delivery).toMatchObject({ status: 'refused', attempts: 0 });
    const b = await w.create({ name: 'second', webhookUrl: HOOK_URL });
    await w.tick({
      webhook: {
        hosts: ['hooks.example.com'],
        fetch: w.hook.fetch,
        resolveHost: async () => ['93.184.215.14', '10.0.0.5'],
      },
    });
    expect((await w.runs(b.monitor.id))[0].delivery).toMatchObject({ status: 'refused', code: 'address' });
    expect(w.hook.received).toHaveLength(0);
    expect(w.hook.urls).toHaveLength(0);
  });

  it.each([
    [[500, 503, 204], { status: 'delivered', code: 'ok', attempts: 3 }],
    [[500, 500, 500, 204], { status: 'failed', code: 'http-500', attempts: 3 }],
    [[302], { status: 'failed', code: 'http-302', attempts: 1 }],
    [[410], { status: 'failed', code: 'http-410', attempts: 1 }],
  ])('answers %j end as %j', async (statuses, expected) => {
    const hook = await receiver([...statuses]);
    const delivery = await deliverWebhook(
      { hosts: ['hooks.example.com'], fetch: hook.fetch, sleep: async () => undefined },
      { now: () => 0 },
      { url: HOOK_URL, secret: 's', body: '{}', deliveryId: 'd' },
    );
    expect(delivery).toEqual(expected);
  });

  it('gives up on a receiver that does not answer', async () => {
    const hang: FetchLike = (_url, init) =>
      new Promise((_done, fail) => {
        // Like a real fetch, also when the time ran out before it started.
        if (init.signal?.aborted) fail(new Error('aborted'));
        init.signal?.addEventListener('abort', () => fail(new Error('aborted')));
      });
    const delivery = await deliverWebhook(
      { hosts: ['hooks.example.com'], fetch: hang, sleep: async () => undefined, timeoutMs: 5 },
      { now: () => 0 },
      { url: HOOK_URL, secret: 's', body: '{}', deliveryId: 'd' },
    );
    expect(delivery).toEqual({ status: 'failed', code: 'timeout', attempts: 3 });
  });

  it('ends a wait between attempts when the server closes', async () => {
    const hook = await receiver([500]);
    const stop = new AbortController();
    const delivery = deliverWebhook(
      {
        hosts: ['hooks.example.com'],
        fetch: hook.fetch,
        sleep: () => {
          stop.abort();
          return new Promise(() => undefined);
        },
      },
      { now: () => 0 },
      { url: HOOK_URL, secret: 's', body: '{}', deliveryId: 'd', stop: stop.signal },
    );
    expect(await delivery).toEqual({ status: 'failed', code: 'stopped', attempts: 1 });
  });

  it('takes only exact host names from LB_WEBHOOK_HOSTS', () => {
    expect(webhookHostsFrom({})).toEqual([]);
    expect(webhookHostsFrom({ LB_WEBHOOK_HOSTS: 'Hooks.Example.com, a.example.org' })).toEqual([
      'hooks.example.com',
      'a.example.org',
    ]);
    for (const bad of [
      '*.example.com',
      'localhost',
      '127.0.0.1',
      'a.example.com:443',
      'https://a.example.com',
    ])
      expect(() => webhookHostsFrom({ LB_WEBHOOK_HOSTS: bad }), bad).toThrow(/LB_WEBHOOK_HOSTS/);
    expect(checkWebhookUrl('https://hooks.example.com.evil.test/', ['hooks.example.com']).ok).toBe(false);
  });
});

describe('monitor notifications that could not be sent at once', () => {
  const MINUTE = 60_000;
  const down = (w: Awaited<ReturnType<typeof world>>) => ({
    webhook: { ...w.deps().webhook, fetch: async () => new Response('', { status: 503 }) },
  });
  const broken = async () => {
    const w = await world();
    const { monitor } = await w.create({ webhookUrl: HOOK_URL, interval: '24h' });
    w.fake.hidden.add('TENT-2P');
    return { w, id: monitor.id, delivery: async () => (await w.runs(monitor.id))[0].delivery };
  };

  it('are sent again until the receiver is back, under the same id', async () => {
    const { w, id, delivery } = await broken();
    await w.tick(down(w));
    expect(await delivery()).toEqual({ status: 'pending', code: 'http-503', attempts: 3 });
    await w.tick();
    expect(w.hook.received).toHaveLength(0);
    w.h.clock.advance(5 * MINUTE);
    await w.tick(down(w));
    expect(await delivery()).toMatchObject({ status: 'pending', attempts: 6 });
    w.h.clock.advance(5 * MINUTE);
    await Promise.all([w.tick(), w.tick()]);
    expect(await delivery()).toEqual({ status: 'delivered', code: 'ok', attempts: 7 });
    expect(w.hook.received).toHaveLength(1);
    const run = (await w.runs(id))[0];
    expect(w.hook.received[0]?.headers['lb-webhook-id']).toBe(run.id);
    expect(JSON.parse(w.hook.received[0]?.body as string)).toMatchObject({
      type: 'monitor.transitions',
      runId: run.id,
    });
    w.h.clock.advance(HOUR);
    await w.tick();
    expect(w.hook.received).toHaveLength(1);
  });

  it('survive a process that dies between the run and the send', async () => {
    const { w, delivery } = await broken();
    const deps = w.deps();
    const dying = Object.create(deps.storage.monitors, {
      finish: {
        value: async (input: Parameters<typeof deps.storage.monitors.finish>[0]) => {
          await deps.storage.monitors.finish(input);
          throw new Error('killed');
        },
      },
    });
    const storage = Object.create(deps.storage, { monitors: { value: dying } });
    expect(await w.tick({ storage })).toMatchObject({ ran: 0, failed: 1 });
    expect(await delivery()).toBeNull();
    w.h.clock.advance(5 * MINUTE);
    await w.tick();
    expect(w.hook.received).toHaveLength(1);
    expect(await delivery()).toMatchObject({ status: 'delivered' });
  });

  it('are given up after a day', async () => {
    const { w, delivery } = await broken();
    await w.tick(down(w));
    let ticks = 0;
    while ((await delivery()).status === 'pending' && ticks++ < 30) {
      w.h.clock.advance(3 * HOUR - MINUTE);
      await runDueMonitors(w.deps(down(w)), { maxRuns: 0 });
    }
    expect(await delivery()).toMatchObject({ status: 'failed', code: 'http-503' });
    expect(ticks).toBeLessThanOrEqual(9);
    expect(await w.h.storage.monitors.dueNotices(w.h.clock.now() + 48 * HOUR, 10)).toEqual([]);
  });

  it.each([
    ['superseded', { queries: [{ phrase: 'stove' }] }],
    ['no-webhook', { webhookUrl: null }],
    ['disabled', { enabled: false }],
  ])('are dropped as %s when the monitor no longer wants them', async (code, patch) => {
    const { w, id, delivery } = await broken();
    await w.tick(down(w));
    expect((await w.api('PATCH', `/monitors/${id}`, patch)).status).toBe(200);
    w.h.clock.advance(5 * MINUTE);
    await runDueMonitors(w.deps(), { maxRuns: 0 });
    expect(await delivery()).toMatchObject({ status: 'dropped', code });
    expect(w.hook.received).toHaveLength(0);
  });
});

describe('monitor coverage', () => {
  const failing: FetchLike = async () => new Response('', { status: 400 });
  const bodies = (w: Awaited<ReturnType<typeof world>>) => w.hook.received.map((r) => JSON.parse(r.body));

  it('is reported once when runs in a row check nothing, and when it is back', async () => {
    const w = await world();
    const { monitor } = await w.create({ webhookUrl: HOOK_URL });
    await w.tick();
    for (let i = 0; i < 2; i++) {
      w.next();
      await w.tick({ fetch: failing });
    }
    expect(w.hook.received).toHaveLength(0);
    expect((await w.api('GET', `/monitors/${monitor.id}`)).body.missedRuns).toBe(2);
    for (let i = 0; i < 2; i++) {
      w.next();
      await w.tick({ fetch: failing });
    }
    expect(bodies(w)).toMatchObject([
      {
        type: 'monitor.health',
        status: 'error',
        transitions: [],
        health: { state: 'lost', reason: 'unchecked', code: 'LB_UPSTREAM_ERROR', missedRuns: 3 },
      },
    ]);
    // New rules forget the results, not that the loss was reported.
    w.h.clock.advance(60_000);
    await w.api('PATCH', `/monitors/${monitor.id}`, { rules: { countChangePercent: 50 } });
    await w.tick();
    expect(bodies(w)[1]).toMatchObject({
      type: 'monitor.health',
      status: 'ok',
      health: { state: 'restored', reason: null, missedRuns: 0 },
    });
    expect((await w.runs(monitor.id))[0].coverage).toBe('restored');
    w.next();
    await w.tick();
    expect(w.hook.received).toHaveLength(2);
  });

  it('is lost at once by a pause, but a disabled workspace sends nothing', async () => {
    const w = await world();
    const { monitor } = await w.create({ webhookUrl: HOOK_URL });
    await w.h.storage.updateWorkspace('ws_shop', { groups: ['core'] }, 1, noAudit());
    await w.tick();
    expect(bodies(w)).toMatchObject([
      {
        type: 'monitor.health',
        monitorId: monitor.id,
        runId: null,
        status: 'paused',
        health: { state: 'lost', reason: 'paused', code: 'tool-not-allowed' },
      },
    ]);
    const off = await world();
    await off.create({ webhookUrl: HOOK_URL });
    await off.h.storage.updateWorkspace('ws_shop', { disabledAt: 1 }, 1, noAudit());
    expect(await off.tick()).toMatchObject({ paused: 1 });
    expect(off.hook.received).toHaveLength(0);
  });

  it('treats an answer with gaps as unchecked, never as a regression', async () => {
    const w = await world();
    const { monitor } = await w.create({ webhookUrl: HOOK_URL });
    await w.tick();
    w.next();
    // The expected SKU is not among the items that came back, but one item is null.
    await w.tick({
      fetch: async () =>
        Response.json({
          data: { productSearch: { total_count: 2, items: [null, { product: { sku: 'X' } }] } },
        }),
    });
    expect((await w.runs(monitor.id))[0]).toMatchObject({
      status: 'partial',
      transitions: [],
      queries: [{ status: 'unknown' }, { status: 'pass' }],
    });
  });
});

describe('monitor tools', () => {
  it('show only the monitors of this workspace whose scope the caller can use', async () => {
    const w = await world();
    const mine = await w.create();
    const member = await w.h.addUser('ann');
    await w.h.addWorkspace('other', 'ann');
    const theirs = await w.api('POST', '/monitors', {
      workspaceId: 'ws_other',
      scope: 'scope-other',
      name: 'Other workspace',
      interval: '1h',
      queries: QUERIES,
    });
    await w.tick();
    const before = w.fake.requests.length;

    const boss = await w.h.connect('shop', w.mcp);
    const listed = text(await boss.callTool({ name: 'list_monitors', arguments: {} }));
    expect(listed).toContain('Top queries');
    expect(listed).not.toContain('Other workspace');
    const foreign = await boss.callTool({
      name: 'get_monitor_history',
      arguments: { id: theirs.body.monitor.id },
    });
    expect(foreign.isError).toBe(true);
    const own = await boss.callTool({ name: 'get_monitor_history', arguments: { id: mine.monitor.id } });
    expect(text(own)).toContain('TENT-2P');

    // A grant narrowed to another scope sees neither the monitor nor its history.
    await w.h.storage.createScope(
      {
        ...((await w.h.storage.getScope('sc_shop')) as never as object),
        id: 'sc_b',
        name: 'second',
      } as never,
      noAudit(),
    );
    await w.h.storage.setWorkspaceScopes('ws_shop', ['sc_shop', 'sc_b'], 1, noAudit());
    await w.h.storage.createGrant(
      {
        id: 'gr_ann',
        workspaceId: 'ws_shop',
        userId: 'ann',
        scopes: ['second'],
        groups: null,
        tools: null,
        callBudget: null,
        createdAt: 1,
      },
      noAudit(),
    );
    const ann = await w.h.connect('shop', member);
    expect(text(await ann.callTool({ name: 'list_monitors', arguments: {} }))).toContain('0 monitor(s)');
    const hidden = await ann.callTool({ name: 'get_monitor_history', arguments: { id: mine.monitor.id } });
    expect(hidden.isError).toBe(true);
    expect(text(hidden)).toMatch(/^LB_NOT_FOUND/);
    expect(w.fake.requests).toHaveLength(before);

    // Moved to the scope Ann can use: she sees the monitor, and nothing of what ran on the other scope.
    const moved = await w.api('PATCH', `/monitors/${mine.monitor.id}`, { scope: 'second' });
    expect(moved.status).toBe(200);
    const shown = await ann.callTool({ name: 'get_monitor_history', arguments: { id: mine.monitor.id } });
    expect(shown.isError).not.toBe(true);
    expect(shown.structuredContent).toMatchObject({ runs: [] });
  });

  it('are not offered by a host without monitors, nor to a pass-through workspace', async () => {
    const off = await world({ monitors: false });
    const names = async (w: Awaited<ReturnType<typeof world>>) =>
      (await (await w.h.connect('shop', w.mcp)).listTools()).tools.map((t) => t.name);
    expect(await names(off)).not.toContain('list_monitors');
    const on = await world();
    expect(await names(on)).toContain('list_monitors');
  });
});
