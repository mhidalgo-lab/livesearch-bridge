// SPDX-License-Identifier: Apache-2.0
// The official MCP SDK client's OAuth support against the authorization server (P6-08): discovery, CIMD and DCR
// registration, PKCE, the token exchange, a tool call through the transport's auth provider, and a refresh.
import {
  auth,
  Client,
  type OAuthClientMetadata,
  type OAuthClientProvider,
  type StoredOAuthClientInformation,
  type StoredOAuthTokens,
  StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client';
import { afterEach, describe, expect, it } from 'vitest';
import type { Harness } from './harness.ts';
import { HOST, noAudit } from './harness.ts';
import { CLIENT_ID, type OAuthWorld, oauthWorld, REDIRECT, signIn } from './oauth-helpers.ts';

const harnesses: Harness[] = [];
afterEach(async () => {
  await Promise.allSettled(harnesses.splice(0).map((h) => h.close()));
});

const SERVER_URL = `http://${HOST}/mcp/shop`;

/** An in-memory provider: what a desktop client keeps in its own storage. */
class MemoryProvider implements OAuthClientProvider {
  info: StoredOAuthClientInformation | undefined;
  stored: StoredOAuthTokens | undefined;
  verifier = '';
  authorizationUrl: URL | undefined;
  get redirectUrl(): string {
    return REDIRECT;
  }
  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: 'SDK test client',
      redirect_uris: [REDIRECT],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    } as OAuthClientMetadata;
  }
  clientInformation(): StoredOAuthClientInformation | undefined {
    return this.info;
  }
  saveClientInformation(info: StoredOAuthClientInformation): void {
    this.info = info;
  }
  tokens(): StoredOAuthTokens | undefined {
    return this.stored;
  }
  saveTokens(tokens: StoredOAuthTokens): void {
    this.stored = tokens;
  }
  redirectToAuthorization(url: URL): void {
    this.authorizationUrl = url;
  }
  saveCodeVerifier(v: string): void {
    this.verifier = v;
  }
  codeVerifier(): string {
    return this.verifier;
  }
}

/** Every request the SDK makes goes to the app in process, as if over the network. */
function appFetch(h: Harness) {
  return async (url: string | URL, init?: RequestInit): Promise<Response> => {
    const headers = new Headers(init?.headers);
    headers.set('host', HOST);
    return h.app.fetch(new Request(url, { ...init, headers }));
  };
}

/** The person in the browser: signs in, allows on the consent page, and hands the code back to the client. */
async function consent(
  w: OAuthWorld,
  authorizationUrl: URL,
  approve: boolean,
): Promise<{ code: string; iss: string | null }> {
  const path = `${authorizationUrl.pathname}${authorizationUrl.search}`;
  let page = await w.b.go(path);
  if (page.status === 303) {
    const back = await signIn(w, path);
    page = await w.b.go(back.headers.get('location') as string);
  }
  if (approve) {
    // A registered client awaits the owner's approval: the page says so, and never redirects.
    expect(page.status).toBe(403);
    expect(page.headers.get('location')).toBeNull();
    const id = authorizationUrl.searchParams.get('client_id') as string;
    await w.h.storage.approveOAuthClient(id, w.h.clock.now(), noAudit());
    page = await w.b.go(path);
  }
  expect(page.status).toBe(200);
  const html = await page.text();
  const fields: Record<string, string> = {};
  for (const m of html.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)"/g)) {
    fields[m[1] as string] = (m[2] as string)
      .replaceAll('&quot;', '"')
      .replaceAll('&#39;', "'")
      .replaceAll('&lt;', '<')
      .replaceAll('&gt;', '>')
      .replaceAll('&amp;', '&');
  }
  const answer = await w.b.post('/oauth/authorize', { ...fields, decision: 'allow' });
  expect(answer.status).toBe(303);
  const back = new URL(answer.headers.get('location') as string);
  return { code: back.searchParams.get('code') as string, iss: back.searchParams.get('iss') };
}

async function connectWithSdk(w: OAuthWorld, provider: MemoryProvider, approve = false): Promise<void> {
  const fetchFn = appFetch(w.h);
  expect(await auth(provider, { serverUrl: SERVER_URL, fetchFn })).toBe('REDIRECT');
  const url = provider.authorizationUrl as URL;
  expect(url.searchParams.get('code_challenge_method')).toBe('S256');
  expect(url.searchParams.get('resource')).toBe(SERVER_URL);
  const { code, iss } = await consent(w, url, approve);
  const done = await auth(provider, {
    serverUrl: SERVER_URL,
    authorizationCode: code,
    ...(iss === null ? {} : { iss }),
    fetchFn,
  });
  expect(done).toBe('AUTHORIZED');
  expect(provider.stored?.access_token).toMatch(/^lba_/);
}

async function callWhoami(w: OAuthWorld, provider: MemoryProvider): Promise<void> {
  const transport = new StreamableHTTPClientTransport(new URL(SERVER_URL), {
    authProvider: provider,
    fetch: appFetch(w.h),
  });
  const client = new Client({ name: 'sdk-oauth', version: '0.0.0' });
  await client.connect(transport);
  try {
    const listed = await client.listTools();
    expect(listed.tools.map((t) => t.name)).toContain('whoami');
    const who = await client.callTool({ name: 'whoami', arguments: {} });
    expect(who.isError).not.toBe(true);
  } finally {
    await client.close();
  }
}

describe('the MCP SDK client (P6-08)', () => {
  it('connects with a client ID metadata document, calls a tool, and refreshes', async () => {
    const w = await oauthWorld({}, {}, harnesses);
    const provider = Object.assign(new MemoryProvider(), { clientMetadataUrl: CLIENT_ID });
    await connectWithSdk(w, provider);
    expect(provider.info?.client_id).toBe(CLIENT_ID);
    await callWhoami(w, provider);

    // A refresh through the SDK rotates the refresh token.
    const before = provider.stored?.refresh_token;
    expect(await auth(provider, { serverUrl: SERVER_URL, fetchFn: appFetch(w.h) })).toBe('AUTHORIZED');
    expect(provider.stored?.refresh_token).toMatch(/^lbr_/);
    expect(provider.stored?.refresh_token).not.toBe(before);
    await callWhoami(w, provider);
  });

  it('registers dynamically while the owner switch is on, then connects', async () => {
    const w = await oauthWorld({ LB_OAUTH_CLIENT_METADATA_HOSTS: '' }, {}, harnesses);
    await w.h.storage.setSetting('oauth.dcr', 'on');
    const provider = new MemoryProvider();
    await connectWithSdk(w, provider, true);
    expect(provider.info?.client_id).toMatch(/^lbc_/);
    await callWhoami(w, provider);
  });
});
