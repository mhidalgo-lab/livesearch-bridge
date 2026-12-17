// SPDX-License-Identifier: Apache-2.0
// Dynamic client registration and the abuse controls of the anonymous OAuth endpoints (ADR-0019, P6-03, P6-06): the
// owner switch, confidential clients, the OAuth rate limiter, the failure throttle and the body cap.
import { afterEach, describe, expect, it } from 'vitest';
import type { AuthFailureThrottle, RateLimiter } from '../src/index.ts';
import { type Harness, noAudit } from './harness.ts';
import {
  authorizeCode,
  CLIENT_ID,
  mcpList,
  ORIGIN,
  oauthWorld,
  pkce,
  RESOURCE,
  tokenRequest,
} from './oauth-helpers.ts';

let harnesses: Harness[] = [];
afterEach(async () => {
  await Promise.all(harnesses.map((h) => h.close()));
  harnesses = [];
});

const world = (env: Record<string, string> = {}, opts = {}) => oauthWorld(env, opts, harnesses);

const register = (h: Harness, body: unknown, address?: string) =>
  h.request('/oauth/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(address ? { 'x-test-address': address } : {}) },
    body: JSON.stringify(body),
  });

describe('dynamic client registration (P6-03)', () => {
  it('does not exist while the owner switch is off', async () => {
    const { h } = await world();
    const res = await register(h, { redirect_uris: ['https://app.example.test/cb'] });
    expect(res.status).toBe(404);
    expect(await h.storage.countOAuthClients()).toBe(0);
  });

  it('registers a public client that can then connect', async () => {
    const w = await world();
    await w.h.storage.setSetting('oauth.dcr', 'on');
    const res = await register(w.h, {
      client_name: 'Desk <b>App</b>',
      redirect_uris: ['https://app.example.test/cb'],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    });
    expect(res.status).toBe(201);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const reg = (await res.json()) as Record<string, unknown>;
    expect(reg['client_id']).toMatch(/^lbc_/);
    expect(reg['client_secret']).toBeUndefined();
    const clientId = reg['client_id'] as string;
    // New registrations wait for an owner's approval (ADR-0019 amendment).
    await w.h.storage.approveOAuthClient(clientId, w.h.clock.now(), noAudit());

    const p = await pkce();
    const code = await authorizeCode(w, p, {
      client_id: clientId,
      redirect_uri: 'https://app.example.test/cb',
    });
    const tokens = await tokenRequest(w.h, {
      grant_type: 'authorization_code',
      code,
      redirect_uri: 'https://app.example.test/cb',
      code_verifier: p.verifier,
      client_id: clientId,
    });
    expect(tokens.status).toBe(200);
    const { access_token } = (await tokens.json()) as { access_token: string };
    expect((await mcpList(w.h, 'shop', access_token)).status).toBe(200);
    // Registration never reached the CIMD host.
    expect(w.client.calls).toEqual([]);
  });

  it('gives a confidential client a secret once, and requires it at the token endpoint', async () => {
    const w = await world();
    await w.h.storage.setSetting('oauth.dcr', 'on');
    const reg = (await (
      await register(w.h, {
        redirect_uris: ['https://app.example.test/cb'],
        token_endpoint_auth_method: 'client_secret_basic',
      })
    ).json()) as { client_id: string; client_secret: string };
    expect(reg.client_secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const stored = await w.h.storage.getOAuthClient(reg.client_id);
    expect(JSON.stringify(stored)).not.toContain(reg.client_secret);
    await w.h.storage.approveOAuthClient(reg.client_id, w.h.clock.now(), noAudit());

    const p = await pkce();
    const code = await authorizeCode(w, p, {
      client_id: reg.client_id,
      redirect_uri: 'https://app.example.test/cb',
    });
    const form = {
      grant_type: 'authorization_code',
      code,
      redirect_uri: 'https://app.example.test/cb',
      code_verifier: p.verifier,
    };
    const without = await tokenRequest(w.h, { ...form, client_id: reg.client_id });
    expect(without.status).toBe(401);
    expect(((await without.json()) as { error: string }).error).toBe('invalid_client');
    const wrong = await tokenRequest(w.h, form, {
      authorization: `Basic ${btoa(`${reg.client_id}:${'x'.repeat(43)}`)}`,
    });
    expect(wrong.status).toBe(401);
    expect(wrong.headers.get('www-authenticate')).toContain('Basic');
    // The code survives a refused client authentication (it is consumed only after the client is known).
    const right = await tokenRequest(w.h, form, {
      authorization: `Basic ${btoa(`${reg.client_id}:${reg.client_secret}`)}`,
    });
    expect(right.status).toBe(200);
  });

  it('refuses an invalid registration with our own words, never echoing the value', async () => {
    const w = await world();
    await w.h.storage.setSetting('oauth.dcr', 'on');
    const res = await register(w.h, { redirect_uris: ['javascript:alert(1)'] });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string; error_description: string };
    expect(body.error).toBe('invalid_redirect_uri');
    expect(body.error_description).not.toContain('javascript');
    const notJson = await w.h.request('/oauth/register', {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: '{}',
    });
    expect(notJson.status).toBe(400);
  });

  it('allows ten registrations an hour per address', async () => {
    const w = await world();
    await w.h.storage.setSetting('oauth.dcr', 'on');
    const body = { redirect_uris: ['https://app.example.test/cb'] };
    for (let i = 0; i < 10; i++) expect((await register(w.h, body)).status).toBe(201);
    const refused = await register(w.h, body);
    expect(refused.status).toBe(429);
    expect(refused.headers.get('retry-after')).toMatch(/^\d+$/);
    expect(await w.h.storage.countOAuthClients('dcr')).toBe(10);
  });
});

describe('abuse controls (P6-06)', () => {
  const refusing: RateLimiter = {
    take: () => ({ ok: false, retryAfterSeconds: 7 }),
    takeAll: () => ({ ok: false, retryAfterSeconds: 7 }),
  };

  it('answers 429 before any storage access when the OAuth limiter refuses', async () => {
    const w = await world({}, { rateLimiter: refusing });
    await w.h.storage.setSetting('oauth.dcr', 'on');
    const before = w.h.queries();
    const token = await tokenRequest(w.h, { grant_type: 'refresh_token', client_id: CLIENT_ID });
    const revoke = await w.h.request('/oauth/revoke', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'token=x&client_id=y',
    });
    expect(token.status).toBe(429);
    expect(revoke.status).toBe(429);
    expect(token.headers.get('retry-after')).toBe('7');
    expect(w.h.queries()).toBe(before);
    // Registration reads only the cached switch before the limiter.
    const reg = await register(w.h, { redirect_uris: ['https://app.example.test/cb'] });
    expect(reg.status).toBe(429);
    expect(await w.h.storage.queryAudit({ action: 'auth' })).toEqual([]);
  });

  it('audits the first failures and, past the throttle, answers 429 and writes nothing', async () => {
    let fails = 0;
    const throttle: AuthFailureThrottle = { fail: () => (++fails > 2 ? 30 : 0) };
    const w = await world({}, { throttle });
    const bad = () =>
      tokenRequest(w.h, { grant_type: 'authorization_code', client_id: 'https://nobody.test/c' });
    expect((await bad()).status).toBe(401);
    expect((await bad()).status).toBe(401);
    const third = await bad();
    expect(third.status).toBe(429);
    expect(third.headers.get('retry-after')).toBe('30');
    const rows = await w.h.storage.queryAudit({ name: 'oauth.token.denied' });
    expect(rows.map((r) => r.outcome)).toEqual(['client_unknown', 'client_unknown']);
  });

  it('caps the body of the anonymous endpoints at 16 KiB', async () => {
    const w = await world();
    const res = await w.h.request('/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: `grant_type=authorization_code&code=${'a'.repeat(17 * 1024)}`,
    });
    expect(res.status).toBe(413);
  });

  it('never makes an anonymous request fetch a client document', async () => {
    const w = await world();
    for (let i = 0; i < 5; i++) {
      await w.b.go(
        `/oauth/authorize?client_id=${encodeURIComponent(CLIENT_ID)}&resource=${encodeURIComponent(RESOURCE)}`,
      );
      await tokenRequest(w.h, { grant_type: 'authorization_code', client_id: CLIENT_ID, code: 'x' });
    }
    expect(w.client.calls).toEqual([]);
    expect(ORIGIN).toBe('http://localhost:8787');
  });
});
