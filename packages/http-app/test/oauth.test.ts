// SPDX-License-Identifier: Apache-2.0
// The OAuth 2.1 authorization server (ADR-0019): discovery, authorization with consent, tokens, refresh rotation,
// revocation, the workspace binding of tokens, and what OAuth must not change.
import { afterEach, describe, expect, it } from 'vitest';
import type { Harness } from './harness.ts';
import { makeHarness } from './harness.ts';
import {
  authorizeCode,
  authorizeQuery,
  CLIENT_ID,
  connectClient,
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

describe('discovery', () => {
  it('serves RFC 8414 metadata with the issuer, endpoints and S256 only', async () => {
    const { h } = await world();
    const res = await h.request('/.well-known/oauth-authorization-server');
    expect(res.status).toBe(200);
    const doc = (await res.json()) as Record<string, unknown>;
    expect(doc['issuer']).toBe(ORIGIN);
    expect(doc['authorization_endpoint']).toBe(`${ORIGIN}/oauth/authorize`);
    expect(doc['token_endpoint']).toBe(`${ORIGIN}/oauth/token`);
    expect(doc['revocation_endpoint']).toBe(`${ORIGIN}/oauth/revoke`);
    expect(doc['code_challenge_methods_supported']).toEqual(['S256']);
    expect(doc['client_id_metadata_document_supported']).toBe(true);
    expect(doc['authorization_response_iss_parameter_supported']).toBe(true);
    // DCR is off until an owner turns it on.
    expect(doc['registration_endpoint']).toBeUndefined();
  });

  it('advertises registration once the owner switch is on', async () => {
    const { h } = await world();
    await h.storage.setSetting('oauth.dcr', 'on');
    h.clock.advance(31_000);
    const doc = (await (await h.request('/.well-known/oauth-authorization-server')).json()) as Record<
      string,
      unknown
    >;
    expect(doc['registration_endpoint']).toBe(`${ORIGIN}/oauth/register`);
  });

  it('serves RFC 9728 metadata for any valid workspace name, and 404 for an invalid one', async () => {
    const { h } = await world();
    const known = await h.request('/.well-known/oauth-protected-resource/mcp/shop');
    expect(known.status).toBe(200);
    expect(await known.json()).toEqual({
      resource: RESOURCE,
      authorization_servers: [ORIGIN],
      scopes_supported: ['mcp'],
      bearer_methods_supported: ['header'],
    });
    // An unknown workspace answers the same way: the document cannot be used to list workspaces.
    const unknown = await h.request('/.well-known/oauth-protected-resource/mcp/nothing-here');
    expect(unknown.status).toBe(200);
    expect(((await unknown.json()) as { resource: string }).resource).toBe(`${ORIGIN}/mcp/nothing-here`);
    expect((await h.request('/.well-known/oauth-protected-resource/mcp/Bad%20Name')).status).toBe(404);
    expect((await h.request('/.well-known/oauth-protected-resource')).status).toBe(404);
  });

  it('answers the anonymous endpoints from any origin with CORS *, and nothing else', async () => {
    const { h } = await world();
    const origin = { origin: 'https://claude.example.test' };
    const meta = await h.request('/.well-known/oauth-authorization-server', { headers: origin });
    expect(meta.status).toBe(200);
    expect(meta.headers.get('access-control-allow-origin')).toBe('*');
    expect(meta.headers.get('access-control-allow-credentials')).toBeNull();
    const pre = await h.request('/oauth/token', {
      method: 'OPTIONS',
      headers: { ...origin, 'access-control-request-method': 'POST' },
    });
    expect(pre.status).toBe(204);
    expect(pre.headers.get('access-control-allow-origin')).toBe('*');
    const token = await tokenRequest(h, { grant_type: 'refresh_token' }, origin);
    expect(token.headers.get('access-control-allow-origin')).toBe('*');
    // The MCP endpoint, the admin API and the authorization endpoint keep the T16 rule.
    expect((await h.request('/mcp/shop', { method: 'POST', headers: origin })).status).toBe(403);
    expect((await h.request('/admin/v1/me', { headers: origin })).status).toBe(403);
    const authz = await h.request(authorizeQuery(await pkce()), { headers: origin });
    expect(authz.status).toBe(403);
    expect(authz.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('points a 401 on /mcp at the workspace metadata, with invalid_token when a token was refused', async () => {
    const { h } = await world();
    const none = await h.request('/mcp/shop', { method: 'POST' });
    expect(none.status).toBe(401);
    expect(none.headers.get('www-authenticate')).toBe(
      `Bearer resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp/shop", scope="mcp"`,
    );
    const bad = await h.request('/mcp/shop', { method: 'POST', token: `lba_aaaaaaaa_${'x'.repeat(43)}` });
    expect(bad.status).toBe(401);
    expect(bad.headers.get('www-authenticate')).toContain('error="invalid_token"');
  });
});

describe('OAuth off', () => {
  it('has no OAuth route and a plain Bearer challenge', async () => {
    const { h } = await world({ LB_OAUTH: 'off', LB_OAUTH_CLIENT_METADATA_HOSTS: '' });
    for (const path of [
      '/.well-known/oauth-authorization-server',
      '/.well-known/oauth-protected-resource/mcp/shop',
      '/oauth/authorize',
    ]) {
      expect((await h.request(path)).status, path).toBe(404);
    }
    expect((await tokenRequest(h, { grant_type: 'authorization_code' })).status).toBe(404);
    const res = await h.request('/mcp/shop', { method: 'POST' });
    expect(res.headers.get('www-authenticate')).toBe('Bearer');
    // An `lba_` token is just a malformed device token.
    expect((await mcpList(h, 'shop', `lba_aaaaaaaa_${'x'.repeat(43)}`)).status).toBe(401);
  });

  it('keeps OAuth away from a server without the panel settings', async () => {
    const h = await makeHarness({ admin: true });
    harnesses.push(h);
    expect((await h.request('/.well-known/oauth-authorization-server')).status).toBe(404);
  });
});

describe('authorization endpoint', () => {
  it('sends a person without a session to sign in, without fetching the client or writing anything', async () => {
    const w = await world();
    const before = await w.h.storage.queryAudit({});
    const res = await w.b.go(authorizeQuery(await pkce()));
    expect(res.status).toBe(303);
    const location = res.headers.get('location') as string;
    expect(location.startsWith('/auth/login?next=%2Foauth%2Fauthorize%3F')).toBe(true);
    expect(w.client.calls).toEqual([]);
    expect(await w.h.storage.queryAudit({})).toEqual(before);
  });

  it('comes back from sign-in to the consent page, which names the client, workspace and tools', async () => {
    const w = await world();
    w.client.document = { ...w.client.document, client_name: '<script>alert(1)</script> Evil "App"' };
    const query = authorizeQuery(await pkce());
    const back = await signIn(w, query);
    expect(back.status).toBe(303);
    expect(back.headers.get('location')).toBe(query);
    const page = await w.b.go(query);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('&lt;script&gt;');
    expect(html).toContain('client.example.test');
    expect(html).toContain('shop');
    expect(html).toContain('127.0.0.1');
    expect(html).toContain('search_products');
    const csp = page.headers.get('content-security-policy') ?? '';
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).not.toContain('form-action');
    expect(w.client.calls).toEqual([CLIENT_ID]);
  });

  it('shows an error page, never a redirect, for an unknown client or a foreign redirect URI', async () => {
    const w = await world();
    await signIn(w);
    const p = await pkce();
    for (const extra of [
      { client_id: 'https://elsewhere.example.test/client.json' },
      { client_id: 'lbc_AAAAAAAAAAAAAAAAAAAAAA' },
      { redirect_uri: 'https://attacker.example.test/cb' },
      { redirect_uri: 'http://127.0.0.1:1/other' },
      { client_id: undefined },
    ]) {
      const res = await w.b.go(authorizeQuery(p, extra));
      expect(res.status, JSON.stringify(extra)).toBe(400);
      expect(res.headers.get('location')).toBeNull();
    }
    // The foreign host was never fetched.
    expect(w.client.calls.every((u) => u === CLIENT_ID)).toBe(true);
  });

  it('sends later errors back to the client with state and iss', async () => {
    const w = await world();
    await signIn(w);
    const p = await pkce();
    const cases: Array<[Record<string, string | undefined>, string]> = [
      [{ code_challenge_method: 'plain' }, 'invalid_request'],
      [{ code_challenge: undefined }, 'invalid_request'],
      [{ response_type: 'token' }, 'unsupported_response_type'],
      [{ resource: undefined }, 'invalid_target'],
      [{ resource: 'https://other.example.test/mcp/shop' }, 'invalid_target'],
      [{ scope: 'mcp "x"' }, 'invalid_scope'],
    ];
    for (const [extra, error] of cases) {
      const res = await w.b.go(authorizeQuery(p, extra));
      expect(res.status, JSON.stringify(extra)).toBe(303);
      const to = new URL(res.headers.get('location') as string);
      expect(to.origin + to.pathname).toBe('http://127.0.0.1:33418/callback');
      expect(to.searchParams.get('error')).toBe(error);
      expect(to.searchParams.get('state')).toBe('st-123');
      expect(to.searchParams.get('iss')).toBe(ORIGIN);
    }
  });

  it('refuses a workspace the person cannot reach with the same page as one that does not exist', async () => {
    const w = await world();
    await w.h.addUser('bob', 'member');
    await w.h.addWorkspace('secret', 'bob');
    await signIn(w);
    const p = await pkce();
    const theirs = await w.b.go(authorizeQuery(p, { resource: `${ORIGIN}/mcp/secret` }));
    const missing = await w.b.go(authorizeQuery(p, { resource: `${ORIGIN}/mcp/nowhere` }));
    expect(theirs.status).toBe(403);
    expect(missing.status).toBe(403);
    expect(theirs.headers.get('location')).toBeNull();
    const strip = (s: string) => s.replace(/Request id: <code>[^<]+<\/code>|Request [0-9a-f-]+/g, '');
    expect(strip(await theirs.text())).toBe(strip(await missing.text()));
  });

  it('redirects with access_denied when the person denies', async () => {
    const w = await world();
    await signIn(w);
    const page = await w.b.go(authorizeQuery(await pkce()));
    const fields = formFields(await page.text());
    const res = await w.b.post('/oauth/authorize', { ...fields, decision: 'deny' });
    expect(res.status).toBe(303);
    const to = new URL(res.headers.get('location') as string);
    expect(to.searchParams.get('error')).toBe('access_denied');
    expect(to.searchParams.get('iss')).toBe(ORIGIN);
    expect(to.searchParams.get('code')).toBeNull();
  });

  it('requires the CSRF layers on the consent post', async () => {
    const w = await world();
    await signIn(w);
    const page = await w.b.go(authorizeQuery(await pkce()));
    const fields = formFields(await page.text());
    const crossSite = await w.b.post(
      '/oauth/authorize',
      { ...fields, decision: 'allow' },
      {
        'sec-fetch-site': 'cross-site',
      },
    );
    expect(crossSite.status).toBe(403);
    const noToken = await w.b.post('/oauth/authorize', { ...fields, _csrf: 'x', decision: 'allow' });
    expect(noToken.status).toBe(403);
    expect(crossSite.headers.get('location')).toBeNull();
  });

  it('refuses a consent post without a session', async () => {
    const w = await world();
    const res = await w.b.post('/oauth/authorize', { decision: 'allow' });
    expect(res.status).toBe(401);
  });
});

describe('token endpoint and the connection', () => {
  it('runs the whole flow: code, tokens, an MCP call, refresh, revocation', async () => {
    const w = await world();
    const tokens = await connectClient(w);
    expect(tokens.token_type).toBe('Bearer');
    expect(tokens.expires_in).toBe(3600);
    expect(tokens.scope).toBe('mcp');
    expect(tokens.access_token).toMatch(/^lba_/);
    expect(tokens.refresh_token).toMatch(/^lbr_/);

    const client = await w.h.connect('shop', tokens.access_token);
    const listed = await client.listTools();
    expect(listed.tools.map((t) => t.name)).toContain('search_products');
    const who = await client.callTool({ name: 'whoami', arguments: {} });
    expect(who.isError).not.toBe(true);
    // The audit row names the connection, not a device token.
    const rows = await w.h.storage.queryAudit({ action: 'tool' });
    expect(rows[0]?.connectionId).toMatch(/.+/);
    expect(rows[0]?.tokenId).toBeNull();

    const refreshed = await tokenRequest(w.h, {
      grant_type: 'refresh_token',
      refresh_token: tokens.refresh_token,
      client_id: CLIENT_ID,
    });
    expect(refreshed.status).toBe(200);
    expect(refreshed.headers.get('cache-control')).toBe('no-store');
    expect(refreshed.headers.get('pragma')).toBe('no-cache');
    const next = (await refreshed.json()) as { access_token: string; refresh_token: string };
    expect(next.refresh_token).not.toBe(tokens.refresh_token);
    expect((await mcpList(w.h, 'shop', next.access_token)).status).toBe(200);

    const revoked = await w.h.request('/oauth/revoke', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: next.refresh_token, client_id: CLIENT_ID }).toString(),
    });
    expect(revoked.status).toBe(200);
    expect((await mcpList(w.h, 'shop', next.access_token)).status).toBe(401);
    const after = await tokenRequest(w.h, {
      grant_type: 'refresh_token',
      refresh_token: next.refresh_token,
      client_id: CLIENT_ID,
    });
    expect(after.status).toBe(400);
  });

  it('answers revocation of an unknown or foreign token with 200 and changes nothing', async () => {
    const w = await world();
    const tokens = await connectClient(w);
    const res = await w.h.request('/oauth/revoke', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: `lbr_aaaaaaaa_${'x'.repeat(43)}`, client_id: CLIENT_ID }).toString(),
    });
    expect(res.status).toBe(200);
    expect((await mcpList(w.h, 'shop', tokens.access_token)).status).toBe(200);
  });

  it('refuses a wrong verifier, redirect URI, resource, client and grant type', async () => {
    const w = await world();
    const p = await pkce();
    const code = await authorizeCode(w, p);
    const base = {
      grant_type: 'authorization_code',
      code,
      redirect_uri: REDIRECT,
      code_verifier: p.verifier,
      client_id: CLIENT_ID,
    };
    // Each refusal consumes the code (single use), so every case gets its own.
    const wrongVerifier = await tokenRequest(w.h, { ...base, code_verifier: (await pkce()).verifier });
    expect(wrongVerifier.status).toBe(400);
    expect(((await wrongVerifier.json()) as { error: string }).error).toBe('invalid_grant');

    const p2 = await pkce();
    const code2 = await authorizeCode(w, p2);
    const wrongRedirect = await tokenRequest(w.h, {
      ...base,
      code: code2,
      code_verifier: p2.verifier,
      redirect_uri: 'http://127.0.0.1:9/elsewhere',
    });
    expect(((await wrongRedirect.json()) as { error: string }).error).toBe('invalid_grant');

    const p3 = await pkce();
    const code3 = await authorizeCode(w, p3);
    const wrongResource = await tokenRequest(w.h, {
      ...base,
      code: code3,
      code_verifier: p3.verifier,
      resource: `${ORIGIN}/mcp/other`,
    });
    expect(((await wrongResource.json()) as { error: string }).error).toBe('invalid_grant');

    const unknownClient = await tokenRequest(w.h, { ...base, client_id: 'https://client.example.test/x' });
    expect(unknownClient.status).toBe(401);
    expect(((await unknownClient.json()) as { error: string }).error).toBe('invalid_client');

    const grant = await tokenRequest(w.h, { grant_type: 'password', client_id: CLIENT_ID });
    expect(((await grant.json()) as { error: string }).error).toBe('unsupported_grant_type');

    const json = await w.h.request('/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(base),
    });
    expect(json.status).toBe(400);
  });

  it('expires a code after two minutes', async () => {
    const w = await world();
    const p = await pkce();
    const code = await authorizeCode(w, p);
    w.h.clock.advance(121_000);
    const res = await tokenRequest(w.h, {
      grant_type: 'authorization_code',
      code,
      redirect_uri: REDIRECT,
      code_verifier: p.verifier,
      client_id: CLIENT_ID,
    });
    expect(((await res.json()) as { error: string }).error).toBe('invalid_grant');
  });

  it('revokes the connection when a code is presented a second time', async () => {
    const w = await world();
    const p = await pkce();
    const code = await authorizeCode(w, p);
    const form = {
      grant_type: 'authorization_code',
      code,
      redirect_uri: REDIRECT,
      code_verifier: p.verifier,
      client_id: CLIENT_ID,
    };
    const first = (await (await tokenRequest(w.h, form)).json()) as { access_token: string };
    expect((await mcpList(w.h, 'shop', first.access_token)).status).toBe(200);
    const again = await tokenRequest(w.h, form);
    expect(again.status).toBe(400);
    expect((await mcpList(w.h, 'shop', first.access_token)).status).toBe(401);
    expect(await w.h.storage.queryAudit({ name: 'oauth.code.reused' })).toHaveLength(1);
  });

  it('gives the first replay of a just-rotated token one fresh pair; further replays inside the window are refused without revoking', async () => {
    const w = await world();
    const tokens = await connectClient(w);
    const refresh = (t: string) =>
      tokenRequest(w.h, { grant_type: 'refresh_token', refresh_token: t, client_id: CLIENT_ID });
    const next = (await (await refresh(tokens.refresh_token)).json()) as Tokens;
    // Within the grace window, the first replay (a client that lost the answer) gets a pair of its own.
    w.h.clock.advance(5_000);
    const graced = await refresh(tokens.refresh_token);
    expect(graced.status).toBe(200);
    const extra = (await graced.json()) as Tokens;
    expect(extra.refresh_token).not.toBe(next.refresh_token);
    expect((await mcpList(w.h, 'shop', extra.access_token)).status).toBe(200);
    expect((await mcpList(w.h, 'shop', next.access_token)).status).toBe(200);
    // A second replay, still within the window: refused, but a client racing itself keeps its connection.
    const second = await refresh(tokens.refresh_token);
    expect(second.status).toBe(400);
    expect((await mcpList(w.h, 'shop', next.access_token)).status).toBe(200);
    expect(await w.h.storage.queryAudit({ name: 'oauth.refresh.reused' })).toHaveLength(0);
    // After the window, the same token is reuse: the whole connection ends.
    w.h.clock.advance(6_000);
    expect((await refresh(tokens.refresh_token)).status).toBe(400);
    expect((await mcpList(w.h, 'shop', next.access_token)).status).toBe(401);
    expect((await mcpList(w.h, 'shop', extra.access_token)).status).toBe(401);
    expect((await refresh(next.refresh_token)).status).toBe(400);
    const reused = await w.h.storage.queryAudit({ name: 'oauth.refresh.reused' });
    expect(reused).toHaveLength(1);
    expect(reused[0]?.outcome).toBe('refresh-reuse');
  });

  it('treats any replay after the grace window as reuse', async () => {
    const w = await world();
    const tokens = await connectClient(w);
    const refresh = (t: string) =>
      tokenRequest(w.h, { grant_type: 'refresh_token', refresh_token: t, client_id: CLIENT_ID });
    const next = (await (await refresh(tokens.refresh_token)).json()) as Tokens;
    w.h.clock.advance(11_000);
    expect((await refresh(tokens.refresh_token)).status).toBe(400);
    expect((await mcpList(w.h, 'shop', next.access_token)).status).toBe(401);
    expect(await w.h.storage.queryAudit({ name: 'oauth.refresh.reused' })).toHaveLength(1);
  });

  it('answers two of three parallel refreshes (one rotation, one grace pair) and keeps the connection', async () => {
    const w = await world();
    const tokens = await connectClient(w);
    const form = { grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: CLIENT_ID };
    const answers = await Promise.all([tokenRequest(w.h, form), tokenRequest(w.h, form)]);
    expect(answers.map((r) => r.status)).toEqual([200, 200]);
    const pairs = (await Promise.all(answers.map((r) => r.json()))) as Tokens[];
    expect(pairs[0]?.refresh_token).not.toBe(pairs[1]?.refresh_token);
    for (const pair of pairs) expect((await mcpList(w.h, 'shop', pair.access_token)).status).toBe(200);
    // A third, inside the window: refused, nothing revoked.
    expect((await tokenRequest(w.h, form)).status).toBe(400);
    for (const pair of pairs) expect((await mcpList(w.h, 'shop', pair.access_token)).status).toBe(200);
  });

  it('expires the access token after an hour and the refresh token after 30 idle days', async () => {
    const w = await world();
    const tokens = await connectClient(w);
    w.h.clock.advance(3_600_001);
    expect((await mcpList(w.h, 'shop', tokens.access_token)).status).toBe(401);
    const fresh = await tokenRequest(w.h, {
      grant_type: 'refresh_token',
      refresh_token: tokens.refresh_token,
      client_id: CLIENT_ID,
    });
    expect(fresh.status).toBe(200);
    const pair = (await fresh.json()) as { refresh_token: string };
    w.h.clock.advance(30 * 86_400_000 + 1);
    const stale = await tokenRequest(w.h, {
      grant_type: 'refresh_token',
      refresh_token: pair.refresh_token,
      client_id: CLIENT_ID,
    });
    expect(stale.status).toBe(400);
  });

  it('cuts a disabled user off at once', async () => {
    const w = await world();
    const tokens = await connectClient(w);
    await w.h.storage.updateUser('ann', { disabledAt: w.h.clock.now() }, { audit: auditRow(w.h) });
    expect((await mcpList(w.h, 'shop', tokens.access_token)).status).toBe(401);
    const refresh = await tokenRequest(w.h, {
      grant_type: 'refresh_token',
      refresh_token: tokens.refresh_token,
      client_id: CLIENT_ID,
    });
    expect(refresh.status).toBe(400);
  });
});

describe('the workspace binding (P6-02)', () => {
  it('refuses a token on another workspace, even one the person can reach', async () => {
    const w = await world();
    await w.h.addWorkspace('other', 'ann');
    const tokens = await connectClient(w);
    expect((await mcpList(w.h, 'shop', tokens.access_token)).status).toBe(200);
    const elsewhere = await mcpList(w.h, 'other', tokens.access_token);
    expect(elsewhere.status).toBe(401);
    expect(elsewhere.headers.get('www-authenticate')).toBe(
      `Bearer resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp/other", scope="mcp", error="invalid_token"`,
    );
    expect((await mcpList(w.h, 'nowhere', tokens.access_token)).status).toBe(401);
  });

  it('never accepts an OAuth token on the admin API, and keeps device tokens working', async () => {
    const w = await world();
    const tokens = await connectClient(w);
    expect((await w.h.request('/admin/v1/me', { token: tokens.access_token })).status).toBe(401);
    expect((await mcpList(w.h, 'shop', w.annToken)).status).toBe(200);
  });

  it('answers 403 on its own workspace once the grant is gone, and refuses the refresh', async () => {
    const w = await world();
    await w.h.addWorkspace('other', 'ann');
    const tokens = await connectClient(w);
    await w.h.storage.deleteGrant('gr_shop_ann', { audit: auditRow(w.h) });
    const lost = await mcpList(w.h, 'shop', tokens.access_token);
    expect(lost.status).toBe(403);
    expect(((await lost.json()) as { error: { code: string } }).error.code).toBe('insufficient_scope');
    // Another workspace (one that exists and one that does not) still answers 401: no oracle.
    expect((await mcpList(w.h, 'other', tokens.access_token)).status).toBe(401);
    expect((await mcpList(w.h, 'nowhere', tokens.access_token)).status).toBe(401);
    const refreshed = await tokenRequest(w.h, {
      grant_type: 'refresh_token',
      refresh_token: tokens.refresh_token,
      client_id: CLIENT_ID,
    });
    expect(refreshed.status).toBe(400);
    expect(((await refreshed.json()) as { error: string }).error).toBe('invalid_grant');
  });
});

describe('connections: replacement and the cap (P6-04)', () => {
  it('replaces the connection of the same client and workspace', async () => {
    const w = await world();
    const first = await connectClient(w);
    const second = await connectClient(w);
    expect((await mcpList(w.h, 'shop', first.access_token)).status).toBe(401);
    expect((await mcpList(w.h, 'shop', second.access_token)).status).toBe(200);
    expect(await w.h.storage.countLiveOAuthConnections('ann', w.h.clock.now())).toBe(1);
  });

  it('shows the cap on the consent page and issues no code at ten connections', async () => {
    const w = await world();
    for (let i = 0; i < 10; i++) await w.h.addWorkspace(`w${i}`, 'ann');
    for (let i = 0; i < 10; i++) await connectClient(w, { resource: `${ORIGIN}/mcp/w${i}` });
    const page = await w.b.go(authorizeQuery(await pkce()));
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('10 connected apps');
    expect(html).not.toContain('value="allow"');
    const fields = formFields(html);
    const tried = await w.b.post('/oauth/authorize', { ...fields, decision: 'allow' });
    expect(tried.status).toBe(200);
    expect(tried.headers.get('location')).toBeNull();
    // A replacement is still allowed at the cap.
    const again = await w.b.go(authorizeQuery(await pkce(), { resource: `${ORIGIN}/mcp/w0` }));
    expect(await again.text()).toContain('value="allow"');
  });
});

/** An audit row for direct storage changes in a test. */
function auditRow(h: Harness) {
  return {
    at: h.clock.now(),
    requestId: 'test',
    userId: null,
    tokenId: null,
    workspaceId: null,
    scopes: [],
    action: 'admin' as const,
    name: 'test',
    target: null,
    argNames: [],
    upstreamRequests: 0,
    durationMs: 0,
    outcome: 'ok',
    keyFingerprint: null,
  };
}
