// SPDX-License-Identifier: Apache-2.0
// Regression tests for the phase 3 hardening round: batch amplification, atomic quota, client address, whoami.
import { FailureThrottle } from '@livesearch-bridge/auth';
import { afterEach, describe, expect, it } from 'vitest';
import {
  clientKey,
  createTokenBucketLimiter,
  MAX_BATCH_MESSAGES,
  memoryFailureThrottle,
  tenantLimiters,
} from '../src/index.ts';
import { type Harness, makeHarness, text } from './harness.ts';

let h: Harness;
afterEach(() => h.close());

const whoamiCall = (id: number) => ({
  jsonrpc: '2.0',
  id,
  method: 'tools/call',
  params: { name: 'whoami', arguments: { probe: false } },
});

const post = (token: string, body: unknown) =>
  h.request('/mcp/main', {
    method: 'POST',
    token,
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify(body),
  });

describe('JSON-RPC batches', () => {
  it('charges the token and user buckets once per tools/call, not once per request', async () => {
    h = await makeHarness({
      rateLimiter: createTokenBucketLimiter({ perMinute: { token: 10, user: 100, credential: 100 } }),
    });
    const token = await h.addUser('u1');
    await h.addWorkspace('main', 'u1');
    const batch = (n: number) => Array.from({ length: n }, (_, i) => whoamiCall(i + 1));
    expect((await post(token, batch(6))).status).toBe(200);
    // 6 of 10 used: a second batch of 6 does not fit (the refused request still costs its one unit), 3 more do.
    const refused = await post(token, batch(6));
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    expect((await post(token, batch(3))).status).toBe(200);
    expect((await post(token, batch(1))).status).toBe(429);
  });

  it('charges resource reads and completions of a batch one by one too', async () => {
    h = await makeHarness({
      rateLimiter: createTokenBucketLimiter({ perMinute: { token: 10, user: 100, credential: 100 } }),
    });
    const token = await h.addUser('u1');
    await h.addWorkspace('main', 'u1');
    const reads = Array.from({ length: 6 }, (_, i) => ({
      jsonrpc: '2.0',
      id: i + 1,
      method: 'resources/read',
      params: { uri: 'livesearch://scopes' },
    }));
    expect((await post(token, reads)).status).toBe(200);
    expect((await post(token, reads)).status).toBe(429);
  });

  it('refuses a batch over the message cap with our own message', async () => {
    h = await makeHarness();
    const token = await h.addUser('u1');
    await h.addWorkspace('main', 'u1');
    const ok = await post(
      token,
      Array.from({ length: MAX_BATCH_MESSAGES }, (_, i) => whoamiCall(i)),
    );
    expect(ok.status).toBe(200);
    const res = await post(
      token,
      Array.from({ length: MAX_BATCH_MESSAGES + 1 }, (_, i) => whoamiCall(i)),
    );
    expect(res.status).toBe(400);
    expect(await res.text()).toContain(`at most ${MAX_BATCH_MESSAGES} messages`);
  });

  it('does not leave the token bucket debited when the user bucket refuses', async () => {
    h = await makeHarness({
      rateLimiter: createTokenBucketLimiter({ perMinute: { token: 5, user: 3, credential: 100 } }),
    });
    const token = await h.addUser('u1');
    await h.addWorkspace('main', 'u1');
    // The batch of 4 passes the first unit then fails the other three on the user bucket (2 left).
    expect(
      (
        await post(
          token,
          Array.from({ length: 4 }, (_, i) => whoamiCall(i)),
        )
      ).status,
    ).toBe(429);
    // Only the first unit was taken from each bucket: two singles still fit.
    expect([(await post(token, whoamiCall(1))).status, (await post(token, whoamiCall(2))).status]).toEqual([
      200, 200,
    ]);
    expect((await post(token, whoamiCall(3))).status).toBe(429);
  });
});

describe('rate limiter', () => {
  it('takeAll debits every bucket or none', () => {
    const rl = createTokenBucketLimiter({ perMinute: { token: 5, user: 2, credential: 10 } });
    expect(rl.takeAll(['token:a', 'user:a'], 3, 0).ok).toBe(false);
    // The token bucket is still full: five single takes succeed.
    for (let i = 0; i < 5; i++) expect(rl.take('token:a', 1, 0).ok).toBe(true);
    expect(rl.takeAll(['token:b', 'user:b'], 2, 0).ok).toBe(true);
    expect(rl.take('user:b', 1, 0).ok).toBe(false);
  });

  it('keeps a map per class, so churn in one class cannot evict another', () => {
    const rl = createTokenBucketLimiter({ perMinute: { token: 2, user: 2, credential: 2 }, maxKeys: 3 });
    rl.take('user:victim', 2, 0);
    for (let i = 0; i < 100; i++) rl.take(`credential:k${i}`, 1, 0);
    expect(rl.take('user:victim', 1, 0).ok).toBe(false); // still drained, not reset by the churn
  });
});

describe('daily quota is atomic', () => {
  it('lets exactly quota upstream attempts through under concurrency', async () => {
    h = await makeHarness();
    await h.addUser('u1');
    const ws = await h.addWorkspace('main', 'u1', { dailyQuota: 7 });
    const { LimiterPool } = await import('@livesearch-bridge/core');
    const limiters = tenantLimiters({
      pool: new LimiterPool(5),
      rate: createTokenBucketLimiter({ perMinute: { token: 1000, user: 1000, credential: 1000 } }),
      storage: h.storage,
      clock: h.clock,
      workspace: ws,
    });
    const results = await Promise.allSettled(
      Array.from({ length: 40 }, () => limiters.for('cred').run(async () => 'ran')),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(7);
    const day = new Date(h.clock.now()).toISOString().slice(0, 10);
    expect((await h.storage.getUsage(ws.id, day)).upstreamRequests).toBe(7);
  });

  it('also charges a pass-through key to one bucket of the user, so cycling keys does not help', async () => {
    h = await makeHarness();
    await h.addUser('u1');
    const ws = await h.addWorkspace('main', 'u1');
    const { LimiterPool } = await import('@livesearch-bridge/core');
    const limiters = tenantLimiters({
      pool: new LimiterPool(5),
      rate: createTokenBucketLimiter({ perMinute: { token: 1000, user: 1000, credential: 3 } }),
      storage: h.storage,
      clock: h.clock,
      workspace: ws,
      passThroughUserId: 'u1',
    });
    const outcomes: boolean[] = [];
    for (let i = 0; i < 6; i++) {
      outcomes.push(
        await limiters
          .for(`key-${i}`)
          .run(async () => 'ran')
          .then(
            () => true,
            () => false,
          ),
      );
    }
    expect(outcomes).toEqual([true, true, true, false, false, false]);
  });
});

describe('client address', () => {
  it('parses IPs without node:net and keys IPv6 by /64', () => {
    expect(clientKey('203.0.113.7')).toBe('203.0.113.7');
    expect(clientKey('2001:db8:1:2:3:4:5:6')).toBe('2001:db8:1:2::/64');
    expect(clientKey('2001:DB8:1:2:ffff::1')).toBe('2001:db8:1:2::/64');
    expect(clientKey('::1')).toBe('0:0:0:0::/64');
    expect(clientKey('::ffff:203.0.113.7')).toBe('203.0.113.7');
    for (const bad of [
      '',
      'unknown',
      '999.1.1.1',
      '1.2.3',
      '01.2.3.4',
      '1.2.3.4:80',
      '[::1]',
      'fe80::1%eth0',
      '1::2::3',
      '1:2:3:4:5:6:7:8:9',
      '1:2:3:4:5:6:7::8',
      '12345::1',
      '::g',
      '203.0.113.1, 1.1.1.1',
    ]) {
      expect(clientKey(bad), bad).toBeUndefined();
    }
  });

  const attempt = async (hh: Harness, xff: string): Promise<number> =>
    (
      await hh.request('/mcp/main', {
        method: 'POST',
        headers: { authorization: 'Bearer nope', 'x-forwarded-for': xff, 'content-type': 'application/json' },
        body: '{}',
      })
    ).status;

  it('ignores a forwarded hop that is not an IP and falls back to the peer', async () => {
    h = await makeHarness({
      trustProxy: true,
      throttle: memoryFailureThrottle(new FailureThrottle({ limit: 2 })),
      clientAddress: () => '10.0.0.1',
    });
    const codes: number[] = [];
    for (let i = 0; i < 4; i++) codes.push(await attempt(h, `junk-${i}`));
    expect(codes.filter((c) => c === 429)).toHaveLength(3);
  });

  it('counts a peer address that is not an IP address as "unknown", never by its text', async () => {
    let n = 0;
    h = await makeHarness({
      throttle: memoryFailureThrottle(new FailureThrottle({ limit: 2 })),
      // A different junk value for every request: were it used as the key, nobody would ever be throttled.
      clientAddress: () => `junk-${n++}`,
    });
    const codes: number[] = [];
    for (let i = 0; i < 4; i++) codes.push(await attempt(h, '10.9.9.9'));
    expect(codes.filter((c) => c === 429)).toHaveLength(3);
  });

  it('throttles an IPv6 client by its /64, not by address', async () => {
    h = await makeHarness({
      trustProxy: true,
      throttle: memoryFailureThrottle(new FailureThrottle({ limit: 2 })),
      clientAddress: () => '10.0.0.1',
    });
    const codes: number[] = [];
    for (let i = 0; i < 4; i++) codes.push(await attempt(h, `2001:db8:1:2:${i}::${i + 1}`));
    expect(codes.filter((c) => c === 429)).toHaveLength(3);
    // Another /64 is not affected.
    expect(await attempt(h, '2001:db8:1:3::1')).toBe(401);
  });
});

describe('whoami on the team server', () => {
  it('does not show the key hint, but keeps the environment id and store codes', async () => {
    h = await makeHarness();
    const token = await h.addUser('u1');
    await h.addWorkspace('main', 'u1');
    const client = await h.connect('main', token);
    const result = await client.callTool({ name: 'whoami', arguments: { probe: false } });
    const t = text(result);
    expect(t).toMatch(/apiKey[\s\S]*set \(not shown\)/);
    expect(t).toContain('environmentId');
    expect(t).toContain('storeViewCode');
    const structured = (result as { structuredContent?: { scope?: Record<string, unknown> } })
      .structuredContent;
    expect(structured?.scope?.['apiKey']).toBe('set (not shown)');
    expect(JSON.stringify(structured)).not.toMatch(/\.\.\./);
  });
});
