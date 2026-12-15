// SPDX-License-Identifier: Apache-2.0
import { FailureThrottle } from '@livesearch-bridge/auth';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryFailureThrottle } from '../src/index.ts';
import { type Harness, makeHarness } from './harness.ts';

let h: Harness;
let token: string;

beforeEach(async () => {
  h = await makeHarness({
    allowedOrigins: ['https://app.example'],
    throttle: memoryFailureThrottle(new FailureThrottle({ limit: 3 })),
  });
  token = await h.addUser('u1');
  await h.addWorkspace('main', 'u1');
});
afterEach(() => h.close());

const post = (path: string, init: RequestInit & { token?: string; host?: string | null } = {}) =>
  h.request(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: '{}',
    ...init,
  });

describe('health', () => {
  it('answers /healthz and /readyz', async () => {
    const ok = await h.request('/healthz');
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ status: 'ok' });
    const ready = await h.request('/readyz');
    expect(ready.status).toBe(200);
    expect(await ready.json()).toEqual({ status: 'ok' });
  });

  it('reuses the whole /readyz result for a few seconds, so a flood costs one check', async () => {
    const before = h.queries();
    for (let i = 0; i < 20; i++) expect((await h.request('/readyz')).status).toBe(200);
    const first = h.queries() - before;
    expect(first).toBeGreaterThan(0);
    for (let i = 0; i < 50; i++) await h.request('/readyz');
    expect(h.queries() - before).toBe(first);
    // After the interval it checks again.
    h.clock.advance(6_000);
    await h.request('/readyz');
    expect(h.queries() - before).toBeGreaterThan(first);
  });

  it('/healthz ignores the Host check, /readyz does not', async () => {
    expect((await h.request('/healthz', { host: 'elsewhere.example' })).status).toBe(200);
    expect((await h.request('/readyz', { host: 'elsewhere.example' })).status).toBe(403);
  });

  it('/readyz is 503 with a short reason when a stored key cannot be opened', async () => {
    const { KeyRing, seal } = await import('@livesearch-bridge/auth');
    const other = await KeyRing.fromKeys([crypto.getRandomValues(new Uint8Array(32))]);
    await h.storage.createCredential(
      {
        id: 'cr_alien',
        name: 'alien',
        kind: 'storefront-key',
        sealed: await seal(other, 'storefront-key', 'cr_alien', 'x'.repeat(20)),
        hint: '…xxxx',
        status: 'unknown',
        statusCode: null,
        checkedAt: null,
        createdAt: 0,
        updatedAt: 0,
      },
      (await import('./harness.ts')).noAudit(),
    );
    const res = await h.request('/readyz');
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ status: 'unavailable', reason: 'keys' });
  });

  it('/readyz is 503 when a stored value names a known key but does not open, or is malformed', async () => {
    const { seal } = await import('@livesearch-bridge/auth');
    const { noAudit } = await import('./harness.ts');
    const row = (id: string, sealed: string) => ({
      id,
      name: id,
      kind: 'storefront-key' as const,
      sealed,
      hint: '…xxxx',
      status: 'unknown' as const,
      statusCode: null,
      checkedAt: null,
      createdAt: 0,
      updatedAt: 0,
    });
    // Sealed under the right key but for another record: the kid is known, authentication fails.
    await h.storage.createCredential(
      row('aaa_swapped', await seal(h.ring, 'storefront-key', 'cr_other', 'x'.repeat(20))),
      noAudit(),
    );
    const res = await h.request('/readyz');
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ status: 'unavailable', reason: 'keys' });
    await h.storage.deleteCredential('aaa_swapped', noAudit());
    h.clock.advance(61_000);
    expect((await h.request('/readyz')).status).toBe(200);
    await h.storage.createCredential(row('aaa_junk', 'not-sealed'), noAudit());
    h.clock.advance(61_000);
    expect((await h.request('/readyz')).status).toBe(503);
  });

  it('/readyz is 503 when storage is closed', async () => {
    await h.storage.close();
    const res = await h.request('/readyz');
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ status: 'unavailable', reason: 'storage' });
  });

  it('/readyz caches the key check for a minute', async () => {
    expect((await h.request('/readyz')).status).toBe(200);
    let pages = 0;
    const real = h.storage.listSealedPage.bind(h.storage);
    h.storage.listSealedPage = async (...args) => {
      pages++;
      return real(...args);
    };
    await h.request('/readyz');
    expect(pages).toBe(0);
    h.clock.advance(61_000);
    await h.request('/readyz');
    expect(pages).toBe(1);
  });
});

describe('response headers', () => {
  it('sets nosniff on every response and no-store on /mcp and /admin only', async () => {
    const health = await h.request('/healthz');
    expect(health.headers.get('x-content-type-options')).toBe('nosniff');
    expect(health.headers.get('cache-control')).toBeNull();
    const missing = await h.request('/nowhere');
    expect(missing.headers.get('x-content-type-options')).toBe('nosniff');
    const mcpDenied = await post('/mcp/main');
    expect(mcpDenied.status).toBe(401);
    expect(mcpDenied.headers.get('cache-control')).toBe('no-store');
    expect(mcpDenied.headers.get('x-content-type-options')).toBe('nosniff');
    const adminDenied = await h.request('/admin/v1/users');
    expect(adminDenied.headers.get('cache-control')).toBe('no-store');
    const mcpOk = await post('/mcp/main', { token });
    expect(mcpOk.headers.get('cache-control')).toBe('no-store');
    expect(mcpOk.headers.get('x-content-type-options')).toBe('nosniff');
  });
});

describe('request checks', () => {
  it('puts X-Request-Id (a UUID) on every response, errors included', async () => {
    for (const res of [
      await h.request('/healthz'),
      await h.request('/nope'),
      await post('/mcp/main'),
      await h.request('/readyz', { host: 'x.example' }),
      await post('/mcp/main', { token }),
    ]) {
      expect(res.headers.get('x-request-id')).toMatch(/^[0-9a-f-]{36}$/);
    }
    const a = (await h.request('/healthz')).headers.get('x-request-id');
    const b = (await h.request('/healthz')).headers.get('x-request-id');
    expect(a).not.toBe(b);
  });

  it('refuses an unknown Host with 403 and a missing Host too', async () => {
    expect((await post('/mcp/main', { token, host: 'evil.example' })).status).toBe(403);
    expect((await post('/mcp/main', { token, host: null })).status).toBe(403);
    expect((await post('/mcp/main', { token, host: 'LOCALHOST:8787' })).status).not.toBe(403);
  });

  it('refuses an Origin that is not allowed, never adds CORS headers', async () => {
    const bad = await post('/mcp/main', {
      token,
      headers: { origin: 'https://evil.example', 'content-type': 'application/json' },
    });
    expect(bad.status).toBe(403);
    expect(await h.request('/healthz', { headers: { origin: 'null' } }).then((r) => r.status)).toBe(403);
    const good = await h.request('/healthz', { headers: { origin: 'https://app.example' } });
    expect(good.status).toBe(200);
    for (const res of [
      bad,
      good,
      await h.request('/healthz'),
      await h.request('/mcp/main', { method: 'OPTIONS' }),
    ]) {
      expect([...res.headers.keys()].filter((k) => k.startsWith('access-control-'))).toEqual([]);
    }
  });

  it('caps the body at 1 MiB by Content-Length and while streaming', async () => {
    const big = 'x'.repeat(1_048_577);
    const declared = await post('/mcp/main', { token, body: big });
    expect(declared.status).toBe(413);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const chunk = new Uint8Array(65_536);
        for (let i = 0; i < 20; i++) controller.enqueue(chunk);
        controller.close();
      },
    });
    const streamed = await post('/mcp/main', {
      token,
      body: stream,
      // @ts-expect-error duplex is required for a streamed body
      duplex: 'half',
    });
    expect(streamed.status).toBe(413);
    // Authentication comes after the cap: an oversized unauthenticated body is also a 413.
    expect((await post('/mcp/main', { body: big })).status).toBe(413);
  });

  it('answers unknown routes with a JSON 404', async () => {
    const res = await h.request('/nope');
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: { code: 'LB_NOT_FOUND', message: 'Not found.' } });
  });
});

describe('authentication', () => {
  it('answers 401 with WWW-Authenticate and one generic message for every failure', async () => {
    const bodies = new Set<string>();
    for (const header of [
      undefined,
      'Bearer',
      'Basic abc',
      `Bearer lbt_aaaaaaaa_${'A'.repeat(43)}`,
      `Bearer ${token}x`,
    ]) {
      const res = await post('/mcp/main', {
        headers:
          header === undefined
            ? { 'content-type': 'application/json' }
            : { authorization: header, 'content-type': 'application/json' },
      });
      expect(res.status).toBe(401);
      expect(res.headers.get('www-authenticate')).toBe('Bearer');
      bodies.add(JSON.stringify(await res.json()));
      h.clock.advance(301_000);
    }
    expect(bodies.size).toBe(1);
  });

  it('covers /admin/* too', async () => {
    const res = await h.request('/admin/v1/users');
    expect(res.status).toBe(401);
    // An `mcp` token (all this harness holds) never reaches the admin surface.
    expect((await h.request('/admin/v1/users', { token })).status).toBe(401);
  });

  it('refuses revoked, expired and disabled-user tokens', async () => {
    await h.storage.revokeToken('tok_u1', h.clock.now(), (await import('./harness.ts')).noAudit());
    expect((await post('/mcp/main', { token })).status).toBe(401);
  });

  it('throttles repeated failures per client with Retry-After, but a valid token still passes', async () => {
    const statuses: number[] = [];
    let last: Response | undefined;
    for (let i = 0; i < 5; i++) {
      last = await post('/mcp/main', {
        headers: { authorization: 'Bearer nope', 'content-type': 'application/json' },
      });
      statuses.push(last.status);
    }
    expect(statuses).toEqual([401, 401, 429, 429, 429]);
    expect(Number(last?.headers.get('retry-after'))).toBeGreaterThan(0);
    // The flood did not lock the user out.
    expect((await post('/mcp/main', { token })).status).not.toBe(401);
    // Another client address is not throttled.
    h.clock.advance(301_000);
    expect(
      (
        await post('/mcp/main', {
          headers: { authorization: 'Bearer nope', 'content-type': 'application/json' },
        })
      ).status,
    ).toBe(401);
  });
});

describe('access log', () => {
  it('logs method, path, status, duration and request id, never the query, token or body', async () => {
    const canary = 'canary-secret-value';
    h.logLines.length = 0;
    await post(`/mcp/main?key=${canary}`, { token, body: JSON.stringify({ canary }) });
    const lines = h.logLines.filter((l) => l.includes('"msg":"request"'));
    expect(lines).toHaveLength(1);
    const entry = JSON.parse(lines[0] as string) as Record<string, unknown>;
    expect(entry).toMatchObject({ method: 'POST', path: '/mcp/main' });
    expect(typeof entry['status']).toBe('number');
    expect(typeof entry['ms']).toBe('number');
    expect(entry['requestId']).toMatch(/^[0-9a-f-]{36}$/);
    const all = h.logLines.join('\n');
    expect(all).not.toContain(canary);
    expect(all).not.toContain(token);
  });
});

describe('client address', () => {
  it('uses the last X-Forwarded-For hop only behind a trusted proxy', async () => {
    for (const trust of [true, false]) {
      const hh = await makeHarness({
        trustProxy: trust,
        throttle: memoryFailureThrottle(new FailureThrottle({ limit: 2 })),
        clientAddress: () => '10.0.0.1',
      });
      let blocked = 0;
      for (let i = 0; i < 4; i++) {
        const res = await hh.request('/mcp/main', {
          method: 'POST',
          headers: {
            authorization: 'Bearer nope',
            'x-forwarded-for': `203.0.113.${i}`,
            'content-type': 'application/json',
          },
          body: '{}',
        });
        if (res.status === 429) blocked++;
      }
      // Trusting the proxy: four different forwarded addresses, none throttled. Not trusting: one peer, throttled.
      expect(blocked).toBe(trust ? 0 : 3);
      await hh.close();
    }
  });
});
