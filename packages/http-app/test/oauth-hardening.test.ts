// SPDX-License-Identifier: Apache-2.0
// The phase 6 audit fixes at the HTTP layer (ADR-0019 amendments): what counts against the failure throttle, pending
// registered clients, the consent page's claims, the pre-sign-in check, per-person limits, the display check, the
// token endpoint's stricter and more lenient rules, the global registration bucket and the exact CORS paths.
import type { FetchLike } from '@livesearch-bridge/core';
import type { Context } from 'hono';
import { afterEach, describe, expect, it } from 'vitest';
import type { AppEnv } from '../src/env.ts';
import { type AuthFailureThrottle, createTokenBucketLimiter, type RateLimiter } from '../src/index.ts';
import { goneMeanwhile, prefixTaken } from '../src/oauth/routes.ts';
import { type Harness, noAudit } from './harness.ts';
import {
  authorizeCode,
  authorizeQuery,
  CLIENT_ID,
  connectClient,
  FakeClientHost,
  formFields,
  mcpList,
  ORIGIN,
  oauthWorld,
  pkce,
  REDIRECT,
  RESOURCE,
  signIn,
  type Tokens,
  tokenRequest,
} from './oauth-helpers.ts';

let harnesses: Harness[] = [];
afterEach(async () => {
  await Promise.all(harnesses.map((h) => h.close()));
  harnesses = [];
});

const world = (env: Record<string, string> = {}, opts = {}) => oauthWorld(env, opts, harnesses);

/** A throttle that never refuses and counts its calls per key. */
function countingThrottle(refuseAfter?: { prefix: string; n: number }) {
  const counts = new Map<string, number>();
  const throttle: AuthFailureThrottle = {
    fail: (key: string) => {
      const n = (counts.get(key) ?? 0) + 1;
      counts.set(key, n);
      return refuseAfter !== undefined && key.startsWith(refuseAfter.prefix) && n > refuseAfter.n ? 30 : 0;
    },
  };
  const total = (prefix = ''): number =>
    [...counts].filter(([k]) => k.startsWith(prefix)).reduce((a, [, n]) => a + n, 0);
  return { throttle, total };
}

const register = (h: Harness, body: unknown, address?: string) =>
  h.request('/oauth/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(address ? { 'x-test-address': address } : {}) },
    body: JSON.stringify(body),
  });

async function registered(w: Awaited<ReturnType<typeof world>>, body: Record<string, unknown> = {}) {
  await w.h.storage.setSetting('oauth.dcr', 'on');
  const res = await register(w.h, { redirect_uris: ['https://app.example.test/cb'], ...body });
  expect(res.status).toBe(201);
  return ((await res.json()) as { client_id: string }).client_id;
}

describe('the failure throttle counts guesses only (finding 1)', () => {
  it('does not count an expired, revoked or replaced OAuth token at /mcp', async () => {
    const t = countingThrottle();
    const w = await world({}, { throttle: t.throttle });
    const tokens = await connectClient(w);
    const before = t.total();
    w.h.clock.advance(3_600_001);
    for (let i = 0; i < 25; i++) expect((await mcpList(w.h, 'shop', tokens.access_token)).status).toBe(401);
    expect(t.total()).toBe(before);
    // A guess counts.
    await mcpList(w.h, 'shop', `lba_aaaaaaaa_${'x'.repeat(43)}`);
    expect(t.total()).toBe(before + 1);
  });

  it('does not count a revoked device token either', async () => {
    const t = countingThrottle();
    const w = await world({}, { throttle: t.throttle });
    await w.h.storage.revokeToken('tok_ann', w.h.clock.now(), noAudit());
    const before = t.total();
    for (let i = 0; i < 25; i++) expect((await mcpList(w.h, 'shop', w.annToken)).status).toBe(401);
    expect(t.total()).toBe(before);
  });

  it('does not count a revoked refresh token, and counts an unknown one', async () => {
    const t = countingThrottle();
    const w = await world({}, { throttle: t.throttle });
    const tokens = await connectClient(w);
    const revoke = await w.h.request('/oauth/revoke', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: tokens.refresh_token, client_id: CLIENT_ID }).toString(),
    });
    expect(revoke.status).toBe(200);
    const before = t.total();
    const refresh = (token: string) =>
      tokenRequest(w.h, { grant_type: 'refresh_token', refresh_token: token, client_id: CLIENT_ID });
    for (let i = 0; i < 5; i++) expect((await refresh(tokens.refresh_token)).status).toBe(400);
    expect(t.total()).toBe(before);
    await refresh(`lbr_aaaaaaaa_${'x'.repeat(43)}`);
    expect(t.total()).toBe(before + 1);
  });
});

describe('the refresh grant after access is lost (finding 4)', () => {
  it('issues no grace pair either', async () => {
    const w = await world();
    const tokens = await connectClient(w);
    const refresh = (t: string) =>
      tokenRequest(w.h, { grant_type: 'refresh_token', refresh_token: t, client_id: CLIENT_ID });
    expect((await refresh(tokens.refresh_token)).status).toBe(200);
    await w.h.storage.deleteGrant('gr_shop_ann', noAudit());
    const replay = await refresh(tokens.refresh_token);
    expect(replay.status).toBe(400);
    expect(((await replay.json()) as { error: string }).error).toBe('invalid_grant');
    const [row] = await w.h.storage.queryAudit({ name: 'oauth.token.denied' });
    expect(row?.outcome).toBe('no_access');
  });
});

describe('registered clients await approval (decision A)', () => {
  it('shows a pending client an awaits-approval page, never a redirect, then the unverified consent page', async () => {
    const w = await world();
    const clientId = await registered(w, { client_name: 'Claude\u3164\u3164 (official)' });
    await signIn(w);
    const query = authorizeQuery(await pkce(), {
      client_id: clientId,
      redirect_uri: 'https://app.example.test/cb',
    });
    const pending = await w.b.go(query);
    expect(pending.status).toBe(403);
    expect(pending.headers.get('location')).toBeNull();
    expect(await pending.text()).toContain('waiting for the server owner to approve it');
    const [denied] = await w.h.storage.queryAudit({ name: 'oauth.authorize.denied' });
    expect(denied?.outcome).toBe('client_pending');

    await w.h.storage.approveOAuthClient(clientId, w.h.clock.now(), noAudit());
    w.h.clock.advance(5 * 60_000);
    const page = await w.b.go(query);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('Unverified app, registered here 5 minutes ago');
    expect(html).toContain('calls itself');
    expect(html).toContain('Claude (official)');
    expect(html).toContain('app.example.test');
  });

  it('refuses a registration that redirects to this server', async () => {
    const w = await world();
    await w.h.storage.setSetting('oauth.dcr', 'on');
    const res = await register(w.h, { redirect_uris: [`${ORIGIN}/admin`] });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe('invalid_redirect_uri');
  });
});

describe('the authorization endpoint before and after sign-in (findings 8, 9)', () => {
  it('shows the error page for a request that cannot succeed, before asking for a sign-in', async () => {
    const w = await world();
    const p = await pkce();
    for (const extra of [
      { response_type: 'token' },
      { code_challenge: undefined },
      { code_challenge_method: 'plain' },
      { redirect_uri: undefined },
      { redirect_uri: 'javascript:alert(1)' },
      { resource: 'https://elsewhere.example/mcp/shop' },
      { client_id: 'not-a-client' },
    ]) {
      const res = await w.b.go(authorizeQuery(p, extra));
      expect(res.status, JSON.stringify(extra)).toBe(400);
    }
    const good = await w.b.go(authorizeQuery(p));
    expect(good.status).toBe(303);
    expect(good.headers.get('location')).toMatch(/^\/auth\/login/);
    expect(w.client.calls).toEqual([]);
  });

  it('grants mcp for unknown scopes instead of refusing', async () => {
    const w = await world();
    const code = await authorizeCode(w, await pkce(), { scope: 'mcp offline_access openid' });
    expect(code).toBeTruthy();
  });

  it('limits each signed-in person, before any client lookup', async () => {
    const base = createTokenBucketLimiter({ perMinute: { token: 1000, user: 2000, credential: 1000 } });
    const rateLimiter: RateLimiter = {
      take: (key, n, now) =>
        key.startsWith('oauth:user:') ? { ok: false, retryAfterSeconds: 9 } : base.take(key, n, now),
      takeAll: (keys, n, now) => base.takeAll(keys, n, now),
    };
    const w = await world({}, { rateLimiter });
    await signIn(w);
    const res = await w.b.go(authorizeQuery(await pkce()));
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('9');
    expect(w.client.calls).toEqual([]);
  });

  it('fetches one client document per person at a time', async () => {
    const host = new FakeClientHost();
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const slow: FetchLike = async (url, init) => {
      await gate;
      return host.fetch(url, init);
    };
    const w = await world({}, { oauthFetch: slow });
    await signIn(w);
    const query = authorizeQuery(await pkce());
    const first = w.b.go(query);
    await new Promise((r) => setTimeout(r, 20));
    const second = await w.b.go(query);
    expect(second.status).toBe(429);
    release();
    expect((await first).status).toBe(200);
    // Cached now: no fetch, no limit.
    expect((await w.b.go(query)).status).toBe(200);
  });

  it('audits a run of refusals for one person only while under their throttle', async () => {
    const t = countingThrottle({ prefix: 'oauth-user:', n: 3 });
    const w = await world({}, { throttle: t.throttle });
    await signIn(w);
    const query = authorizeQuery(await pkce(), { client_id: 'lbc_AAAAAAAAAAAAAAAAAAAAAA' });
    for (let i = 0; i < 10; i++) expect((await w.b.go(query)).status).toBe(400);
    expect(await w.h.storage.queryAudit({ name: 'oauth.authorize.denied' })).toHaveLength(3);
  });
});

describe('the consent form (finding 12)', () => {
  it('shows the page again when the client changed what it says since it was shown', async () => {
    const w = await world();
    const query = authorizeQuery(await pkce());
    let page = await w.b.go(query);
    const back = await signIn(w, query);
    page = await w.b.go(back.headers.get('location') as string);
    const fields = formFields(await page.text());
    expect(fields['client_display']).toMatch(/^[0-9a-f]{32}$/);
    // The document changes; the cached copy expires.
    w.client.document = { ...w.client.document, client_name: 'Someone Else' };
    w.h.clock.advance(301_000);
    const again = await w.b.post('/oauth/authorize', { ...fields, decision: 'allow' });
    expect(again.status).toBe(200);
    const html = await again.text();
    expect(html).toContain('Someone Else');
    const answer = await w.b.post('/oauth/authorize', { ...formFields(html), decision: 'allow' });
    expect(answer.status).toBe(303);
  });

  it('records a client metadata document in the audit log by host and digest, not by URL', async () => {
    const w = await world();
    await connectClient(w);
    const [row] = await w.h.storage.queryAudit({ name: 'oauth.connect' });
    expect(row?.target).toMatch(/^client\.example\.test#[0-9a-f]{12}$/);
  });
});

describe('the token endpoint (findings 6, 7)', () => {
  it('requires redirect_uri with a code, and grant_type always', async () => {
    const w = await world();
    const p = await pkce();
    const code = await authorizeCode(w, p);
    const form = { grant_type: 'authorization_code', code, code_verifier: p.verifier, client_id: CLIENT_ID };
    const missing = await tokenRequest(w.h, form);
    expect(missing.status).toBe(400);
    expect(((await missing.json()) as { error: string }).error).toBe('invalid_request');
    const noGrant = await tokenRequest(w.h, { client_id: CLIENT_ID });
    expect(((await noGrant.json()) as { error: string }).error).toBe('invalid_request');
    // The code was not consumed by the refusals; an empty client_secret is no secret.
    const ok = await tokenRequest(w.h, {
      ...form,
      redirect_uri: REDIRECT,
      resource: RESOURCE,
      client_secret: '',
    });
    expect(ok.status).toBe(200);
  });

  it('issues no refresh token to a client registered without the grant, and refuses its refresh', async () => {
    const w = await world();
    const clientId = await registered(w, { grant_types: ['authorization_code'] });
    await w.h.storage.approveOAuthClient(clientId, w.h.clock.now(), noAudit());
    const p = await pkce();
    const code = await authorizeCode(w, p, {
      client_id: clientId,
      redirect_uri: 'https://app.example.test/cb',
    });
    const res = await tokenRequest(w.h, {
      grant_type: 'authorization_code',
      code,
      code_verifier: p.verifier,
      client_id: clientId,
      redirect_uri: 'https://app.example.test/cb',
    });
    expect(res.status).toBe(200);
    const tokens = (await res.json()) as Partial<Tokens>;
    expect(tokens.refresh_token).toBeUndefined();
    expect((await mcpList(w.h, 'shop', tokens.access_token as string)).status).toBe(200);
    const refresh = await tokenRequest(w.h, {
      grant_type: 'refresh_token',
      refresh_token: `lbr_aaaaaaaa_${'x'.repeat(43)}`,
      client_id: clientId,
    });
    expect(refresh.status).toBe(400);
    expect(((await refresh.json()) as { error: string }).error).toBe('unauthorized_client');
  });

  it('recognises a taken token prefix and a row deleted meanwhile, on both SQL drivers', () => {
    expect(prefixTaken(new Error('UNIQUE constraint failed: oauth_tokens.prefix'))).toBe(true);
    expect(
      prefixTaken(new Error('D1_ERROR: UNIQUE constraint failed: oauth_tokens.prefix: SQLITE_CONSTRAINT')),
    ).toBe(true);
    expect(prefixTaken(new Error('UNIQUE constraint failed: oauth_connections.id'))).toBe(false);
    expect(goneMeanwhile(new Error('FOREIGN KEY constraint failed'))).toBe(true);
    expect(goneMeanwhile(new Error('D1_ERROR: FOREIGN KEY constraint failed: SQLITE_CONSTRAINT'))).toBe(true);
    expect(goneMeanwhile(new Error('disk I/O error'))).toBe(false);
  });
});

describe('registration and CORS (findings 2, 15)', () => {
  it('stops registrations from everyone together at 30 an hour', async () => {
    const w = await world({}, { clientAddress: (c: Context<AppEnv>) => c.req.header('x-test-address') });
    await w.h.storage.setSetting('oauth.dcr', 'on');
    const body = { redirect_uris: ['https://app.example.test/cb'] };
    for (const address of ['192.0.2.1', '192.0.2.2', '192.0.2.3'])
      for (let i = 0; i < 10; i++) expect((await register(w.h, body, address)).status).toBe(201);
    expect((await register(w.h, body, '192.0.2.4')).status).toBe(429);
    w.h.clock.advance(3_600_000);
    expect((await register(w.h, body, '192.0.2.4')).status).toBe(201);
  });

  it('answers CORS only on the exact protected resource metadata path', async () => {
    const w = await world();
    const origin = { origin: 'https://claude.example.test' };
    const ok = await w.h.request('/.well-known/oauth-protected-resource/mcp/shop', { headers: origin });
    expect(ok.headers.get('access-control-allow-origin')).toBe('*');
    for (const path of [
      '/.well-known/oauth-protected-resource/admin/v1',
      '/.well-known/oauth-protected-resource/mcp/shop/extra',
      '/.well-known/oauth-protected-resource/mcp/Bad%20Name',
    ]) {
      const res = await w.h.request(path, { headers: origin });
      expect(res.headers.get('access-control-allow-origin'), path).toBeNull();
    }
  });
});
