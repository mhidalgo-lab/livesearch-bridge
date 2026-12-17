// SPDX-License-Identifier: Apache-2.0
// The authorization request, its redirects, dynamic registration and client authentication (ADR-0019).
import { describe, expect, it } from 'vitest';
import {
  authenticateClient,
  authorizationClientId,
  authorizationCodeRedirect,
  authorizationErrorRedirect,
  hashOAuthSecret,
  type OAuthClientMetadata,
  readClientCredentials,
  registrationResponse,
  validateAuthorizationRequest,
  validateRegistration,
} from '../../src/index.ts';

const ISSUER = 'https://bridge.example.com';
const CHALLENGE = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';
const CLIENT: OAuthClientMetadata = {
  clientId: 'https://client.example.com/oauth/metadata.json',
  kind: 'cimd',
  name: 'Example',
  redirectUris: ['https://client.example.com/cb', 'http://127.0.0.1/callback'],
  authMethod: 'none',
  grantTypes: ['authorization_code', 'refresh_token'],
};

const good = (over: Record<string, string | undefined> = {}): URLSearchParams => {
  const base: Record<string, string | undefined> = {
    response_type: 'code',
    client_id: CLIENT.clientId,
    redirect_uri: 'https://client.example.com/cb',
    code_challenge: CHALLENGE,
    code_challenge_method: 'S256',
    state: 'xyz',
    resource: `${ISSUER}/mcp/default`,
    ...over,
  };
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(base)) if (v !== undefined) p.set(k, v);
  return p;
};

const validate = (params: URLSearchParams, client: OAuthClientMetadata | undefined | null = CLIENT) =>
  validateAuthorizationRequest(params, { issuer: ISSUER, client: client ?? undefined });

describe('authorization request', () => {
  it('accepts a complete request and binds it to one workspace', () => {
    const r = validate(good());
    expect(r).toEqual({
      kind: 'ok',
      request: {
        clientId: CLIENT.clientId,
        redirectUri: 'https://client.example.com/cb',
        codeChallenge: CHALLENGE,
        state: 'xyz',
        resource: `${ISSUER}/mcp/default`,
        workspace: 'default',
        scope: 'mcp',
      },
    });
  });

  it('requires the redirect URI even when only one is registered, and keeps a loopback port', () => {
    const one = { ...CLIENT, redirectUris: ['https://client.example.com/cb'] };
    expect(validate(good({ redirect_uri: undefined }), one)).toEqual({
      kind: 'fatal',
      reason: 'redirect_uri_missing',
    });
    const loop = validate(good({ redirect_uri: 'http://127.0.0.1:40123/callback' }));
    expect(loop.kind === 'ok' && loop.request.redirectUri).toBe('http://127.0.0.1:40123/callback');
    expect(validate(good({ resource: `${ISSUER}/mcp/default/` }))).toMatchObject({
      kind: 'ok',
      request: { resource: `${ISSUER}/mcp/default` },
    });
  });

  it('never redirects for a bad client or redirect URI', () => {
    expect(authorizationClientId(good({ client_id: undefined }))).toEqual({
      kind: 'fatal',
      reason: 'client_id_missing',
    });
    const twice = good();
    twice.append('client_id', 'https://other.example/x');
    expect(validate(twice)).toEqual({ kind: 'fatal', reason: 'client_id_missing' });
    expect(validate(good(), null)).toEqual({ kind: 'fatal', reason: 'client_unknown' });
    expect(validate(good({ client_id: 'https://other.example/x' }))).toEqual({
      kind: 'fatal',
      reason: 'client_unknown',
    });
    expect(validate(good({ redirect_uri: 'https://evil.example/cb' }))).toEqual({
      kind: 'fatal',
      reason: 'redirect_uri_mismatch',
    });
    expect(validate(good({ redirect_uri: undefined }))).toEqual({
      kind: 'fatal',
      reason: 'redirect_uri_missing',
    });
    const twoRedirects = good();
    twoRedirects.append('redirect_uri', 'https://client.example.com/cb');
    expect(validate(twoRedirects)).toEqual({ kind: 'fatal', reason: 'redirect_uri_mismatch' });
  });

  it('sends other errors back to the client with state', () => {
    const cases: [Record<string, string | undefined>, string][] = [
      [{ response_type: 'token' }, 'unsupported_response_type'],
      [{ response_type: undefined }, 'unsupported_response_type'],
      [{ code_challenge: undefined }, 'invalid_request'],
      [{ code_challenge: 'short' }, 'invalid_request'],
      [{ code_challenge_method: 'plain' }, 'invalid_request'],
      [{ code_challenge_method: undefined }, 'invalid_request'],
      [{ scope: 'mcp "quoted"' }, 'invalid_scope'],
      [{ resource: undefined }, 'invalid_target'],
      [{ resource: 'https://evil.example/mcp/default' }, 'invalid_target'],
      [{ resource: `${ISSUER}/admin/v1` }, 'invalid_target'],
    ];
    for (const [over, error] of cases) {
      const r = validate(good(over));
      expect(r, JSON.stringify(over)).toMatchObject({
        kind: 'redirect-error',
        redirectUri: 'https://client.example.com/cb',
        error,
        state: 'xyz',
      });
    }
    expect(validate(good({ scope: 'mcp' })).kind).toBe('ok');
    // Unknown scopes are ignored (RFC 6749 §3.3): the grant is mcp.
    for (const scope of ['admin', 'mcp offline_access', 'openid profile']) {
      const r = validate(good({ scope }));
      expect(r.kind === 'ok' && r.request.scope).toBe('mcp');
    }
  });

  it('refuses repeated parameters and an overlong state without echoing it', () => {
    const twice = good();
    twice.append('resource', `${ISSUER}/mcp/other`);
    expect(validate(twice)).toMatchObject({ kind: 'redirect-error', error: 'invalid_request' });
    const long = validate(good({ state: 'x'.repeat(513) }));
    expect(long).toMatchObject({ kind: 'redirect-error', error: 'invalid_request' });
    expect(long.kind === 'redirect-error' && long.state).toBeUndefined();
  });

  it('error descriptions never repeat submitted values', () => {
    const r = validate(good({ resource: 'https://evil.example/<script>' }));
    expect(r.kind === 'redirect-error' && r.description).not.toContain('evil');
  });
});

describe('authorization redirects', () => {
  it('adds code, state and iss, keeping the redirect URI query', () => {
    const url = new URL(
      authorizationCodeRedirect('https://client.example.com/cb?tenant=1', {
        code: 'abc',
        state: 's t',
        iss: ISSUER,
      }),
    );
    expect(url.origin + url.pathname).toBe('https://client.example.com/cb');
    expect(url.searchParams.get('tenant')).toBe('1');
    expect(url.searchParams.get('code')).toBe('abc');
    expect(url.searchParams.get('state')).toBe('s t');
    expect(url.searchParams.get('iss')).toBe(ISSUER);
  });

  it('carries errors, and works for private-use schemes', () => {
    const url = new URL(
      authorizationErrorRedirect('com.example.app:/cb', {
        error: 'access_denied',
        description: 'The person declined.',
        iss: ISSUER,
      }),
    );
    expect(url.protocol).toBe('com.example.app:');
    expect(url.searchParams.get('error')).toBe('access_denied');
    expect(url.searchParams.get('error_description')).toBe('The person declined.');
    expect(url.searchParams.has('state')).toBe(false);
  });
});

describe('dynamic registration', () => {
  it('normalises a public client', () => {
    const r = validateRegistration({
      redirect_uris: ['https://app.example.com/cb', 'https://app.example.com/cb'],
      client_name: '  My\u202e App \n',
      extra: 'ignored',
    });
    expect(r).toEqual({
      ok: true,
      request: {
        name: 'My App',
        redirectUris: ['https://app.example.com/cb'],
        authMethod: 'none',
        grantTypes: ['authorization_code', 'refresh_token'],
      },
    });
  });

  it('takes a confidential client and builds the response', () => {
    const r = validateRegistration({
      redirect_uris: ['http://127.0.0.1/cb'],
      token_endpoint_auth_method: 'client_secret_basic',
      grant_types: ['authorization_code'],
      response_types: ['code'],
      scope: 'mcp',
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const res = registrationResponse({
      clientId: 'lbc_x',
      issuedAt: 1_800_000_000_500,
      request: r.request,
      clientSecret: 's',
    });
    expect(res).toMatchObject({
      client_id: 'lbc_x',
      client_id_issued_at: 1_800_000_000,
      client_secret: 's',
      client_secret_expires_at: 0,
      grant_types: ['authorization_code'],
      token_endpoint_auth_method: 'client_secret_basic',
    });
    expect(res['client_name']).toBeUndefined();
  });

  it('refuses bad metadata with our own text', () => {
    const cases: [unknown, string][] = [
      [null, 'invalid_client_metadata'],
      [[], 'invalid_client_metadata'],
      [{}, 'invalid_redirect_uri'],
      [{ redirect_uris: [] }, 'invalid_redirect_uri'],
      [{ redirect_uris: 'https://a.example/cb' }, 'invalid_redirect_uri'],
      [{ redirect_uris: ['http://evil.example/cb'] }, 'invalid_redirect_uri'],
      [
        { redirect_uris: Array.from({ length: 11 }, (_, i) => `https://a.example/${i}`) },
        'invalid_redirect_uri',
      ],
      [{ redirect_uris: ['https://a.example/cb'], client_name: 'x'.repeat(1001) }, 'invalid_client_metadata'],
      [{ redirect_uris: ['https://a.example/cb'], client_name: 7 }, 'invalid_client_metadata'],
      [
        { redirect_uris: ['https://a.example/cb'], token_endpoint_auth_method: 'private_key_jwt' },
        'invalid_client_metadata',
      ],
      [
        { redirect_uris: ['https://a.example/cb'], grant_types: ['client_credentials'] },
        'invalid_client_metadata',
      ],
      [
        { redirect_uris: ['https://a.example/cb'], grant_types: ['refresh_token'] },
        'invalid_client_metadata',
      ],
      [{ redirect_uris: ['https://a.example/cb'], response_types: ['token'] }, 'invalid_client_metadata'],
      [{ redirect_uris: ['https://a.example/cb'], scope: 7 }, 'invalid_client_metadata'],
    ];
    for (const [body, error] of cases) {
      const r = validateRegistration(body);
      expect(r, JSON.stringify(body)).toMatchObject({ ok: false, error });
      if (!r.ok) {
        expect(r.description).not.toContain('evil');
        expect(r.description).not.toContain('xxxx');
      }
    }
  });
});

describe('client authentication', () => {
  const basic = (id: string, secret: string): string =>
    `Basic ${btoa(`${encodeURIComponent(id)}:${encodeURIComponent(secret)}`)}`;

  it('reads a public client, client_secret_post and Basic', () => {
    expect(readClientCredentials(undefined, new URLSearchParams({ client_id: 'c' }))).toEqual({
      ok: true,
      credentials: { clientId: 'c', method: 'none' },
    });
    expect(readClientCredentials(null, new URLSearchParams({ client_id: 'c', client_secret: 's' }))).toEqual({
      ok: true,
      credentials: { clientId: 'c', secret: 's', method: 'client_secret_post' },
    });
    expect(readClientCredentials(basic('lbc_a b', 's:+x'), new URLSearchParams())).toEqual({
      ok: true,
      credentials: { clientId: 'lbc_a b', secret: 's:+x', method: 'client_secret_basic' },
    });
    // RFC 6749 §2.3.1: `+` in a Basic part is a space.
    expect(readClientCredentials(`Basic ${btoa('a+b:c')}`, new URLSearchParams())).toMatchObject({
      ok: true,
      credentials: { clientId: 'a b' },
    });
  });

  it('refuses two methods, a mismatched id and malformed headers', () => {
    expect(readClientCredentials(basic('c', 's'), new URLSearchParams({ client_secret: 's' }))).toEqual({
      ok: false,
      reason: 'multiple',
    });
    expect(readClientCredentials(basic('c', 's'), new URLSearchParams({ client_id: 'd' }))).toEqual({
      ok: false,
      reason: 'multiple',
    });
    expect(readClientCredentials(basic('c', 's'), new URLSearchParams({ client_id: 'c' })).ok).toBe(true);
    for (const h of [
      'Bearer x',
      'Basic !!!',
      `Basic ${btoa('nocolon')}`,
      `Basic ${btoa(':s')}`,
      `Basic ${'A'.repeat(2000)}`,
    ]) {
      expect(readClientCredentials(h, new URLSearchParams()), h).toEqual({ ok: false, reason: 'malformed' });
    }
    expect(readClientCredentials(undefined, new URLSearchParams())).toEqual({ ok: false, reason: 'missing' });
    const dup = new URLSearchParams('client_id=a&client_id=b');
    expect(readClientCredentials(undefined, dup)).toEqual({ ok: false, reason: 'malformed' });
  });

  it('authenticates public and confidential clients', async () => {
    const secretHash = await hashOAuthSecret('the-secret');
    const conf = { clientId: 'lbc_x', authMethod: 'client_secret_basic' as const, secretHash };
    expect(
      await authenticateClient(conf, {
        clientId: 'lbc_x',
        secret: 'the-secret',
        method: 'client_secret_basic',
      }),
    ).toBe(true);
    // Either secret method is accepted for a confidential client.
    expect(
      await authenticateClient(conf, {
        clientId: 'lbc_x',
        secret: 'the-secret',
        method: 'client_secret_post',
      }),
    ).toBe(true);
    expect(
      await authenticateClient(conf, { clientId: 'lbc_x', secret: 'wrong', method: 'client_secret_post' }),
    ).toBe(false);
    expect(await authenticateClient(conf, { clientId: 'lbc_x', method: 'none' })).toBe(false);
    expect(
      await authenticateClient(conf, {
        clientId: 'lbc_y',
        secret: 'the-secret',
        method: 'client_secret_post',
      }),
    ).toBe(false);
    const pub = { clientId: 'https://c.example/m', authMethod: 'none' as const, secretHash: null };
    expect(await authenticateClient(pub, { clientId: 'https://c.example/m', method: 'none' })).toBe(true);
    expect(
      await authenticateClient(pub, {
        clientId: 'https://c.example/m',
        secret: 'x',
        method: 'client_secret_post',
      }),
    ).toBe(false);
    const broken = { clientId: 'lbc_x', authMethod: 'client_secret_post' as const, secretHash: null };
    expect(
      await authenticateClient(broken, { clientId: 'lbc_x', secret: '', method: 'client_secret_post' }),
    ).toBe(false);
  });
});
