// SPDX-License-Identifier: Apache-2.0
// OAuth 2.1 for MCP clients on the built Worker (ADR-0019): discovery, dynamic registration, sign-in, consent, code
// exchange with PKCE, an MCP call with the access token, refresh rotation and revocation, all in workerd with D1.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FAKE_API_KEY, FAKE_ENVIRONMENT_ID, FAKE_STORE } from '../../../packages/core/test/harness/index.ts';
import { randomSecret, removeBundle, startWorker, type WorkerHarness } from './harness.ts';

afterAll(removeBundle);

const ORIGIN = 'https://worker.test';
const RESOURCE = `${ORIGIN}/mcp/default`;
const REDIRECT = 'http://127.0.0.1:43110/callback';
const SECRET = randomSecret();

/** A browser over Miniflare: keeps cookies, sends the public origin. */
class Browser {
  readonly jar = new Map<string, string>();
  constructor(readonly w: WorkerHarness) {}
  async go(path: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    if (this.jar.size > 0) headers.set('cookie', [...this.jar].map(([k, v]) => `${k}=${v}`).join('; '));
    const res = (await this.w.mf.dispatchFetch(`${ORIGIN}${path}`, {
      ...init,
      headers,
      redirect: 'manual',
    } as never)) as unknown as Response;
    for (const line of res.headers.getSetCookie()) {
      const [pair = ''] = line.split(';');
      const eq = pair.indexOf('=');
      const value = pair.slice(eq + 1);
      if (value === '' || /max-age=0/i.test(line)) this.jar.delete(pair.slice(0, eq));
      else this.jar.set(pair.slice(0, eq), value);
    }
    return res;
  }
  post(path: string, form: Record<string, string>): Promise<Response> {
    return this.go(path, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        origin: ORIGIN,
        'sec-fetch-site': 'same-origin',
      },
      body: new URLSearchParams(form).toString(),
    });
  }
  formCookie(): string {
    const entry = [...this.jar].find(([k]) => k.endsWith('lb_form'));
    if (entry === undefined) throw new Error('no form cookie');
    return entry[1];
  }
}

const hidden = (html: string): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const m of html.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)"/g))
    out[m[1] as string] = (m[2] as string).replaceAll('&quot;', '"').replaceAll('&amp;', '&');
  return out;
};

const b64url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '');

describe('worker: OAuth for MCP clients', () => {
  let w: WorkerHarness;
  let b: Browser;
  let clientId = '';
  const tokens = { access: '', refresh: '' };

  const tokenCall = async (form: Record<string, string>) => {
    const res = (await w.mf.dispatchFetch(`${ORIGIN}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(form).toString(),
    } as never)) as unknown as Response;
    return { status: res.status, body: (await res.json()) as Record<string, string> };
  };
  const mcp = (token: string) =>
    w.mf.dispatchFetch(RESOURCE, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    } as never) as unknown as Promise<Response>;

  beforeAll(async () => {
    w = await startWorker({
      LB_BOOTSTRAP_SECRET: SECRET,
      LB_PUBLIC_URL: ORIGIN,
      LB_PANEL_TOKEN_SIGNIN: 'on',
      LB_OAUTH: 'on',
    });
    b = new Browser(w);
    // The first request migrates the database. Each isolate caches the registration switch for 30 s: open it before
    // a request reads it.
    expect((await w.request('/readyz')).status).toBe(200);
    await w.storage.setSetting('oauth.dcr', 'on');
  });
  afterAll(() => w.close());

  it('publishes both metadata documents, and challenges an MCP call without a token', async () => {
    const as = await b.go('/.well-known/oauth-authorization-server');
    expect(as.status).toBe(200);
    expect(as.headers.get('access-control-allow-origin')).toBe('*');
    const meta = (await as.json()) as Record<string, unknown>;
    expect(meta['issuer']).toBe(ORIGIN);
    expect(meta['code_challenge_methods_supported']).toEqual(['S256']);
    expect(meta['registration_endpoint']).toBe(`${ORIGIN}/oauth/register`);
    const pr = (await (await b.go('/.well-known/oauth-protected-resource/mcp/default')).json()) as Record<
      string,
      unknown
    >;
    expect(pr['resource']).toBe(RESOURCE);
    expect(pr['authorization_servers']).toEqual([ORIGIN]);
    const challenge = await b.go('/mcp/default', { method: 'POST' });
    expect(challenge.status).toBe(401);
    expect(challenge.headers.get('www-authenticate')).toContain(
      `resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp/default"`,
    );
  });

  it('registers a client while registration is open, and signs the owner in', async () => {
    const boot = await b.go('/admin/v1/bootstrap', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'lb-bootstrap-secret': SECRET },
      body: JSON.stringify({ owner: { name: 'Owner' } }),
    });
    expect(boot.status).toBe(201);
    const admin = ((await boot.json()) as { adminToken: { token: string } }).adminToken.token;
    const api = async (path: string, method: string, body: unknown) =>
      (await w.json<Record<string, unknown>>(`/admin/v1${path}`, {
        method,
        token: admin,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })) as { status: number; body: Record<string, unknown> };
    const credential = await api('/credentials', 'POST', { name: 'north', key: FAKE_API_KEY });
    expect(
      (
        await api('/scopes', 'POST', {
          name: 'north-scope',
          credentialId: credential.body['id'],
          config: {
            api: 'catalog-service',
            environment: 'production',
            environmentId: FAKE_ENVIRONMENT_ID,
            ...FAKE_STORE,
            customerGroup: '0',
          },
        })
      ).status,
    ).toBe(201);
    const workspaces = await w.json<{ items: Array<{ id: string; name: string }> }>('/admin/v1/workspaces', {
      token: admin,
    });
    const ws = workspaces.body.items.find((x) => x.name === 'default');
    expect((await api(`/workspaces/${ws?.id}/scopes`, 'PUT', { scopes: ['north-scope'] })).status).toBe(200);
    const reg = (await w.mf.dispatchFetch(`${ORIGIN}/oauth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: 'Desk', redirect_uris: ['http://127.0.0.1/callback'] }),
    } as never)) as unknown as Response;
    expect(reg.status).toBe(201);
    clientId = ((await reg.json()) as { client_id: string }).client_id;
    expect(clientId).toMatch(/^lbc_/);
    // A registered client waits for an owner's approval (ADR-0019 amendment).
    const approved = await w.json(`/admin/v1/oauth/clients/approve?id=${clientId}`, {
      method: 'POST',
      token: admin,
    });
    expect(approved.status).toBe(204);

    await b.go('/auth/login');
    const signedIn = await b.post('/auth/token', { token: admin, _csrf: b.formCookie(), next: '/admin' });
    expect(signedIn.status).toBe(303);
  });

  it('runs the authorization code flow with PKCE and calls MCP with the access token', async () => {
    const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
    const challenge = b64url(
      new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))),
    );
    const q = new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: REDIRECT,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state: 'xyz',
      resource: RESOURCE,
    });
    const page = await b.go(`/oauth/authorize?${q}`);
    const html = await page.text();
    expect(page.status).toBe(200);
    expect(html).toContain('Desk');
    const allow = await b.post('/oauth/authorize', { ...hidden(html), decision: 'allow' });
    expect(allow.status).toBe(303);
    const back = new URL(allow.headers.get('location') as string);
    expect(`${back.origin}${back.pathname}`).toBe(REDIRECT);
    expect(back.searchParams.get('state')).toBe('xyz');
    expect(back.searchParams.get('iss')).toBe(ORIGIN);

    const exchanged = await tokenCall({
      grant_type: 'authorization_code',
      code: back.searchParams.get('code') as string,
      redirect_uri: REDIRECT,
      code_verifier: verifier,
      client_id: clientId,
      resource: RESOURCE,
    });
    expect(exchanged.status).toBe(200);
    expect(exchanged.body['token_type']).toBe('Bearer');
    tokens.access = exchanged.body['access_token'] as string;
    tokens.refresh = exchanged.body['refresh_token'] as string;
    expect(tokens.access).toMatch(/^lba_/);

    const listed = await mcp(tokens.access);
    expect(listed.status).toBe(200);
    expect(await listed.text()).toContain('search_products');
    const owner = (await w.storage.listUsers())[0];
    expect(await w.storage.countLiveOAuthConnections(owner?.id as string, Date.now())).toBe(1);
  });

  it('rotates the refresh token, then revocation ends the connection', async () => {
    const rotated = await tokenCall({
      grant_type: 'refresh_token',
      refresh_token: tokens.refresh,
      client_id: clientId,
    });
    expect(rotated.status).toBe(200);
    expect(rotated.body['refresh_token']).not.toBe(tokens.refresh);
    expect((await mcp(rotated.body['access_token'] as string)).status).toBe(200);

    const revoke = (await w.mf.dispatchFetch(`${ORIGIN}/oauth/revoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        token: rotated.body['refresh_token'] as string,
        client_id: clientId,
      }).toString(),
    } as never)) as unknown as Response;
    expect(revoke.status).toBe(200);
    expect((await mcp(rotated.body['access_token'] as string)).status).toBe(401);
    const audit = await w.storage.queryAudit({ action: 'auth', limit: 100 });
    expect(audit.map((r) => r.name)).toEqual(
      expect.arrayContaining(['oauth.consent', 'oauth.connect', 'oauth.revoke']),
    );
  });
});
