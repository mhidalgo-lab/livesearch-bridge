// SPDX-License-Identifier: Apache-2.0
// The phase 6 audit fixes in packages/auth (ADR-0019 amendments): client names, redirect schemes, the server's own
// origin, public addresses only for client metadata, the pre-sign-in check, and lenient parsing where clients differ.
import type { FetchLike } from '@livesearch-bridge/core';
import { describe, expect, it } from 'vitest';
import {
  checkClientIdUrl,
  cleanClientName,
  createClientMetadataResolver,
  isPublicIpAddress,
  isValidRedirectUri,
  precheckAuthorizationRequest,
  readClientCredentials,
  validateAuthorizationRequest,
  validateRegistration,
} from '../../src/index.ts';

const ISSUER = 'https://bridge.example.com';
const ID = 'https://client.example.com/oauth/metadata.json';
const DOC = {
  client_id: ID,
  client_name: 'Example client',
  redirect_uris: ['https://client.example.com/cb'],
};
const json = (body: unknown): Response =>
  new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
const clock = { now: () => 1_800_000_000_000 };

describe('client names (T52)', () => {
  it('removes invisible, filler and combining characters and normalises look-alikes', () => {
    expect(cleanClientName('Claude\u3164\u3164 \u{E0041}\u034F\u2800 (verified)')).toBe('Claude (verified)');
    expect(cleanClientName('\uFF23\uFF4C\uFF41\uFF55\uFF44\uFF45')).toBe('Claude');
    // Real scripts keep their marks: Devanagari vowel signs, Thai marks (zero-width joiners go, as in all output).
    expect(cleanClientName('हिन्दी')).toBe('हिन्दी');
    expect(cleanClientName('ภาษาไทย')).toBe('ภาษาไทย');
    // Stacked marks are cut to three.
    expect(cleanClientName('a\u0301\u0301\u0301\u0301\u0301')).toBe('\u00E1\u0301\u0301\u0301'); // NFKC composes the first
    expect(cleanClientName('A\u202Eb\u200Bc\u2060d\uFE0Fe\u115F\u1160\uFFA0f')).toBe('Abcdef');
    expect(cleanClientName('  two\u2028lines\tand   spaces ')).toBe('two lines and spaces');
  });

  it('cuts long names, and treats nothing visible as no name', () => {
    expect(cleanClientName('x'.repeat(200))).toBe('x'.repeat(60));
    expect(cleanClientName('\u3164\u2800\u200B')).toBeNull();
    expect(cleanClientName(undefined)).toBeNull();
    expect(cleanClientName(7)).toBeUndefined();
    expect(cleanClientName('x'.repeat(1001))).toBeUndefined();
  });
});

describe('redirect URIs (T50)', () => {
  it('accepts private-use schemes in reverse-domain form only', () => {
    expect(isValidRedirectUri('com.example.app:/callback')).toBe(true);
    expect(isValidRedirectUri('com.example-app.v2:/cb')).toBe(true);
    for (const bad of [
      'http.s://evil.example/cb',
      'https.evil:/cb',
      'evil.http:/cb',
      'chrome-extension://abc/cb',
      'moz-extension://abc/cb',
      'javascript.x:alert(1)',
      'mailto:a@b.example',
      'app:/cb',
      'com..example:/cb',
      'com.example.:/cb',
    ]) {
      expect(isValidRedirectUri(bad), bad).toBe(false);
    }
  });

  it('never sends a code to this server itself', () => {
    const client = {
      clientId: ID,
      kind: 'cimd' as const,
      name: null,
      redirectUris: [`${ISSUER}/admin/connections`],
      authMethod: 'none' as const,
      grantTypes: ['authorization_code' as const],
    };
    const params = new URLSearchParams({
      client_id: ID,
      redirect_uri: `${ISSUER}/admin/connections`,
      response_type: 'code',
      code_challenge: 'a'.repeat(43),
      code_challenge_method: 'S256',
      resource: `${ISSUER}/mcp/shop`,
    });
    expect(validateAuthorizationRequest(params, { issuer: ISSUER, client })).toEqual({
      kind: 'fatal',
      reason: 'redirect_uri_own_origin',
    });
    expect(validateRegistration({ redirect_uris: [`${ISSUER}/x`] }, { issuer: ISSUER })).toMatchObject({
      ok: false,
      error: 'invalid_redirect_uri',
    });
    expect(checkClientIdUrl(`${ISSUER}/client.json`, 'any', { issuer: ISSUER })).toBe('host_not_allowed');
  });
});

describe('public addresses only (T51)', () => {
  it('classifies addresses', () => {
    for (const ok of ['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111', '2001:4860:4860::8888'])
      expect(isPublicIpAddress(ok), ok).toBe(true);
    for (const bad of [
      '127.0.0.1',
      '10.1.2.3',
      '172.16.0.1',
      '192.168.1.1',
      '169.254.169.254',
      '100.64.0.1',
      '0.0.0.0',
      '224.0.0.1',
      '255.255.255.255',
      '198.18.0.1',
      '::1',
      '::',
      'fe80::1',
      'fc00::1',
      'fd12:3456::1',
      'ff02::1',
      '::ffff:127.0.0.1',
      '::ffff:7f00:1',
      '64:ff9b::a9fe:a9fe',
      '2002:a9fe:a9fe::1',
      '2001:db8::1',
      '2001::1',
      'not-an-ip',
      '',
    ])
      expect(isPublicIpAddress(bad), bad).toBe(false);
  });

  it('refuses a name that resolves to a private address, before any request', async () => {
    let requests = 0;
    const fetch: FetchLike = async () => {
      requests++;
      return json(DOC);
    };
    const make = (addresses: readonly string[] | Error) =>
      createClientMetadataResolver({
        fetch,
        hosts: 'any',
        clock,
        resolveHost: async () => {
          if (addresses instanceof Error) throw addresses;
          return addresses;
        },
      });
    expect(await make(['169.254.169.254']).resolve(ID)).toEqual({ ok: false, error: 'address_refused' });
    expect(await make(['8.8.8.8', '10.0.0.1']).resolve(ID)).toEqual({ ok: false, error: 'address_refused' });
    expect(await make([]).resolve(ID)).toEqual({ ok: false, error: 'address_refused' });
    expect(await make(new Error('ENOTFOUND')).resolve(ID)).toEqual({ ok: false, error: 'unreachable' });
    expect(requests).toBe(0);
    expect((await make(['8.8.8.8']).resolve(ID)).ok).toBe(true);
    expect(requests).toBe(1);
  });

  it('answers from the cache without a request, and says when nothing is cached', async () => {
    const resolver = createClientMetadataResolver({
      fetch: async () => json(DOC),
      hosts: ['client.example.com'],
      clock,
    });
    expect(resolver.cached(ID)).toBeUndefined();
    await resolver.resolve(ID);
    expect(resolver.cached(ID)?.ok).toBe(true);
  });
});

describe('before sign-in (finding 8)', () => {
  const good = (over: Record<string, string | undefined> = {}): URLSearchParams => {
    const base: Record<string, string | undefined> = {
      client_id: ID,
      redirect_uri: 'https://client.example.com/cb',
      response_type: 'code',
      code_challenge: 'a'.repeat(43),
      code_challenge_method: 'S256',
      resource: `${ISSUER}/mcp/shop`,
      ...over,
    };
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(base)) if (v !== undefined) p.set(k, v);
    return p;
  };
  const check = (p: URLSearchParams, cimd = true): boolean =>
    precheckAuthorizationRequest(p, {
      issuer: ISSUER,
      looksLikeClientId: (id) => id.startsWith('lbc_') || (cimd && id.startsWith('https://')),
    });

  it('sends only a plausible request to sign in', () => {
    expect(check(good())).toBe(true);
    expect(check(good(), false)).toBe(false);
    expect(check(good({ client_id: 'something' }))).toBe(false);
    expect(check(good({ redirect_uri: undefined }))).toBe(false);
    expect(check(good({ redirect_uri: 'javascript:alert(1)' }))).toBe(false);
    expect(check(good({ response_type: 'token' }))).toBe(false);
    expect(check(good({ code_challenge: undefined }))).toBe(false);
    expect(check(good({ code_challenge_method: 'plain' }))).toBe(false);
    expect(check(good({ resource: 'https://elsewhere.example/mcp/shop' }))).toBe(false);
  });
});

describe('lenient where clients differ (finding 6)', () => {
  it('treats an empty client_secret as absent', () => {
    const form = new URLSearchParams({ client_id: 'lbc_x', client_secret: '' });
    expect(readClientCredentials(undefined, form)).toEqual({
      ok: true,
      credentials: { clientId: 'lbc_x', method: 'none' },
    });
  });

  it('ignores registration scopes and cuts long names', () => {
    const r = validateRegistration({
      redirect_uris: ['https://a.example/cb'],
      scope: 'openid offline_access',
      client_name: 'n'.repeat(150),
    });
    expect(r.ok && r.request.name).toBe('n'.repeat(60));
  });
});
