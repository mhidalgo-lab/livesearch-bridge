// SPDX-License-Identifier: Apache-2.0
// A browser, a fake identity provider and a fake OAuth client (a CIMD document host) for the OAuth tests (ADR-0019).
import { s256Challenge } from '@livesearch-bridge/auth';
import type { FetchLike } from '@livesearch-bridge/core';
import { expect } from 'vitest';
import { FakeGitHub } from '../../auth/test/helpers/fake-idp.ts';
import { type Harness, type HarnessOptions, HOST, makeHarness, noAudit } from './harness.ts';

export const ORIGIN = `http://${HOST}`;
export const CLIENT_ID = 'https://client.example.test/oauth/client.json';
/** Registered without a port: a loopback redirect matches whatever port the client listens on (RFC 8252 §7.3). */
export const REDIRECT_REGISTERED = 'http://127.0.0.1/callback';
export const REDIRECT = 'http://127.0.0.1:33418/callback';
export const RESOURCE = `${ORIGIN}/mcp/shop`;

export class Browser {
  readonly jar = new Map<string, string>();
  constructor(readonly h: Harness) {}
  cookie(): string {
    return [...this.jar].map(([k, v]) => `${k}=${v}`).join('; ');
  }
  async go(path: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    if (this.jar.size > 0) headers.set('cookie', this.cookie());
    const res = await this.h.request(path, { ...init, headers });
    for (const line of res.headers.getSetCookie()) {
      const [pair = ''] = line.split(';');
      const eq = pair.indexOf('=');
      const name = pair.slice(0, eq);
      const value = pair.slice(eq + 1);
      if (value === '' || /max-age=0/i.test(line)) this.jar.delete(name);
      else this.jar.set(name, value);
    }
    return res;
  }
  post(path: string, form: Record<string, string>, extra: Record<string, string> = {}): Promise<Response> {
    return this.go(path, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        origin: ORIGIN,
        'sec-fetch-site': 'same-origin',
        ...extra,
      },
      body: new URLSearchParams(form).toString(),
    });
  }
}

/** A fake client that publishes its metadata document at `CLIENT_ID`. */
export class FakeClientHost {
  readonly calls: string[] = [];
  document: Record<string, unknown> = {
    client_id: CLIENT_ID,
    client_name: 'Test Client',
    redirect_uris: [REDIRECT_REGISTERED, 'https://app.example.test/cb'],
    token_endpoint_auth_method: 'none',
  };
  readonly fetch: FetchLike = async (url) => {
    this.calls.push(url);
    if (url !== CLIENT_ID) return new Response('not found', { status: 404 });
    return new Response(JSON.stringify(this.document), { headers: { 'content-type': 'application/json' } });
  };
}

export interface OAuthWorld {
  readonly h: Harness;
  readonly gh: FakeGitHub;
  readonly client: FakeClientHost;
  readonly b: Browser;
  /** Ann's device token (`mcp`). */
  readonly annToken: string;
}

export async function oauthWorld(
  extraEnv: Record<string, string> = {},
  harness: Partial<HarnessOptions> = {},
  track: Harness[] = [],
): Promise<OAuthWorld> {
  const gh = new FakeGitHub();
  const client = new FakeClientHost();
  const env = {
    LB_PUBLIC_URL: ORIGIN,
    LB_GITHUB_CLIENT_ID: 'gh-client-id',
    LB_GITHUB_CLIENT_SECRET: gh.clientSecret,
    LB_OAUTH: 'on',
    LB_OAUTH_CLIENT_METADATA_HOSTS: 'client.example.test',
    ...extraEnv,
  };
  const h = await makeHarness({
    admin: true,
    identityEnv: env,
    identityFetch: gh.fetch,
    oauthFetch: client.fetch,
    ...harness,
  });
  track.push(h);
  const annToken = await h.addUser('ann', 'member');
  await h.storage.bindIdentity(
    { id: 'idn-ann', userId: 'ann', provider: 'github', subject: '4242', createdAt: h.clock.now() },
    noAudit(),
  );
  await h.addWorkspace('shop', 'ann');
  return { h, gh, client, b: new Browser(h), annToken };
}

/** Signs the browser in through the fake GitHub; follows the redirect chain back to `next`. */
export async function signIn(w: OAuthWorld, next = '/admin'): Promise<Response> {
  const start = await w.b.go(`/auth/login/github?next=${encodeURIComponent(next)}`);
  expect(start.status).toBe(303);
  const { code, state } = w.gh.authorize(new URL(start.headers.get('location') as string));
  return w.b.go(`/auth/callback/github?code=${code}&state=${state}`);
}

export interface Pkce {
  readonly verifier: string;
  readonly challenge: string;
}

export async function pkce(): Promise<Pkce> {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const verifier = btoa(String.fromCharCode(...bytes))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '');
  return { verifier, challenge: await s256Challenge(verifier) };
}

export function authorizeQuery(p: Pkce, extra: Record<string, string | undefined> = {}): string {
  const base: Record<string, string | undefined> = {
    response_type: 'code',
    client_id: CLIENT_ID,
    redirect_uri: REDIRECT,
    code_challenge: p.challenge,
    code_challenge_method: 'S256',
    state: 'st-123',
    resource: RESOURCE,
    scope: 'mcp',
    ...extra,
  };
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(base)) if (v !== undefined) q.set(k, v);
  return `/oauth/authorize?${q}`;
}

/** The hidden fields of the consent form, read back from the page. */
export function formFields(html: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of html.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)"/g)) {
    const decode = (s: string): string =>
      s
        .replaceAll('&quot;', '"')
        .replaceAll('&#39;', "'")
        .replaceAll('&lt;', '<')
        .replaceAll('&gt;', '>')
        .replaceAll('&amp;', '&');
    out[decode(m[1] as string)] = decode(m[2] as string);
  }
  return out;
}

/** Signs in (when needed), shows the consent page, allows, and returns the code from the redirect. */
export async function authorizeCode(
  w: OAuthWorld,
  p: Pkce,
  extra: Record<string, string | undefined> = {},
): Promise<string> {
  const query = authorizeQuery(p, extra);
  let page = await w.b.go(query);
  if (page.status === 303 && (page.headers.get('location') ?? '').startsWith('/auth/login')) {
    const back = await signIn(w, query);
    expect(back.status).toBe(303);
    page = await w.b.go(back.headers.get('location') as string);
  }
  expect(page.status).toBe(200);
  const fields = formFields(await page.text());
  const answer = await w.b.post('/oauth/authorize', { ...fields, decision: 'allow' });
  expect(answer.status).toBe(303);
  const location = new URL(answer.headers.get('location') as string);
  const code = location.searchParams.get('code');
  expect(code).toBeTruthy();
  return code as string;
}

export function tokenRequest(
  h: Harness,
  form: Record<string, string>,
  headers: Record<string, string> = {},
): Promise<Response> {
  return h.request('/oauth/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
    body: new URLSearchParams(form).toString(),
  });
}

export interface Tokens {
  readonly access_token: string;
  readonly refresh_token: string;
  readonly expires_in: number;
  readonly token_type: string;
  readonly scope: string;
}

/** Runs the whole flow and returns the token answer. */
export async function connectClient(
  w: OAuthWorld,
  extra: Record<string, string | undefined> = {},
): Promise<Tokens> {
  const p = await pkce();
  const code = await authorizeCode(w, p, extra);
  const res = await tokenRequest(w.h, {
    grant_type: 'authorization_code',
    code,
    redirect_uri: extra['redirect_uri'] ?? REDIRECT,
    code_verifier: p.verifier,
    client_id: extra['client_id'] ?? CLIENT_ID,
    resource: extra['resource'] ?? RESOURCE,
  });
  expect(res.status).toBe(200);
  return (await res.json()) as Tokens;
}

/** A JSON-RPC `tools/list` against `/mcp/{workspace}` with a bearer token. */
export function mcpList(h: Harness, workspace: string, token: string): Promise<Response> {
  return h.request(`/mcp/${workspace}`, {
    method: 'POST',
    token,
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2025-06-18',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
  });
}
