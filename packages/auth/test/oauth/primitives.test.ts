// SPDX-License-Identifier: Apache-2.0
// OAuth secrets, PKCE, redirect URIs, resources and discovery documents (ADR-0019).
import { describe, expect, it } from 'vitest';
import {
  authorizationServerMetadata,
  bearerChallenge,
  generateAuthorizationCode,
  generateClientSecret,
  generateDcrClientId,
  generateOAuthToken,
  hashOAuthSecret,
  isAccessTokenShape,
  isAuthorizationCodeShape,
  isClientSecretShape,
  isCodeChallenge,
  isDcrClientId,
  isValidRedirectUri,
  matchRedirectUri,
  OAUTH_ACCESS_TTL_SECONDS,
  OAUTH_CONNECTION_MAX_MS,
  OAUTH_MAX_CONNECTIONS_PER_USER,
  OAUTH_REFRESH_IDLE_MS,
  parseOAuthToken,
  parseToken,
  protectedResourceMetadata,
  redirectDisplayHost,
  redirectKind,
  s256Challenge,
  verifyPkceS256,
  workspaceFromResource,
  workspaceResource,
} from '../../src/index.ts';

const ISSUER = 'https://bridge.example.com';

describe('OAuth tokens', () => {
  it('generates access and refresh tokens with their own tags, stored as SHA-256', async () => {
    const access = await generateOAuthToken('access');
    const refresh = await generateOAuthToken('refresh');
    expect(access.token).toMatch(/^lba_[a-z2-7]{8}_[A-Za-z0-9_-]{43}$/);
    expect(refresh.token).toMatch(/^lbr_[a-z2-7]{8}_[A-Za-z0-9_-]{43}$/);
    expect(access.hash).toBe(await hashOAuthSecret(access.token));
    expect(parseOAuthToken(access.token)).toEqual({ kind: 'access', prefix: access.prefix });
    expect(parseOAuthToken(refresh.token)).toEqual({ kind: 'refresh', prefix: refresh.prefix });
    expect(isAccessTokenShape(access.token)).toBe(true);
    expect(isAccessTokenShape(refresh.token)).toBe(false);
  });

  it('never confuses an OAuth token with a device token', async () => {
    const access = await generateOAuthToken('access');
    expect(parseToken(access.token)).toBeUndefined();
    expect(parseOAuthToken(`lbt_${access.token.slice(4)}`)).toBeUndefined();
  });

  it('refuses malformed tokens', () => {
    for (const bad of [
      '',
      'lba_',
      `lba_ABCDEFGH_${'a'.repeat(43)}`,
      `lba_abcdefgh_${'a'.repeat(42)}`,
      `lba_abcdefgh_${'a'.repeat(44)}`,
      `lbx_abcdefgh_${'a'.repeat(43)}`,
      `lba_abcdefgh_${'a'.repeat(43)}\n`,
      'x'.repeat(10_000),
      42,
      null,
    ]) {
      expect(parseOAuthToken(bad)).toBeUndefined();
    }
  });

  it('generates codes, DCR ids and secrets of the documented shapes', async () => {
    const code = await generateAuthorizationCode();
    expect(isAuthorizationCodeShape(code.value)).toBe(true);
    expect(code.hash).toBe(await hashOAuthSecret(code.value));
    expect(isDcrClientId(generateDcrClientId())).toBe(true);
    expect(isDcrClientId('lbc_short')).toBe(false);
    const secret = await generateClientSecret();
    expect(isClientSecretShape(secret.value)).toBe(true);
    expect(secret.hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('uses the owner-decided lifetimes and cap', () => {
    expect(OAUTH_ACCESS_TTL_SECONDS).toBe(3600);
    expect(OAUTH_REFRESH_IDLE_MS).toBe(30 * 86_400_000);
    expect(OAUTH_CONNECTION_MAX_MS).toBe(90 * 86_400_000);
    expect(OAUTH_MAX_CONNECTIONS_PER_USER).toBe(10);
  });
});

describe('PKCE S256', () => {
  it('derives the S256 challenge (value checked against an independent SHA-256)', async () => {
    const verifier = 'dBjftJeZ4CVP-mJ92K0Y7oQnObA8gOTSa4C39jR6Ng4';
    const challenge = 'm6yCohCMMnCUYFYOty1QUphdC40EZcPkF7h7NABJ2pM';
    expect(await s256Challenge(verifier)).toBe(challenge);
    expect(await verifyPkceS256(verifier, challenge)).toBe(true);
  });

  it('refuses a wrong, short, long or ill-formed verifier', async () => {
    const challenge = await s256Challenge('a'.repeat(43));
    expect(await verifyPkceS256('b'.repeat(43), challenge)).toBe(false);
    expect(await verifyPkceS256('a'.repeat(42), await s256Challenge('a'.repeat(42)))).toBe(false);
    expect(await verifyPkceS256('a'.repeat(129), await s256Challenge('a'.repeat(129)))).toBe(false);
    expect(await verifyPkceS256(`${'a'.repeat(42)}!`, challenge)).toBe(false);
    expect(await verifyPkceS256(undefined, challenge)).toBe(false);
  });

  it('checks the challenge format', () => {
    expect(isCodeChallenge('E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM')).toBe(true);
    expect(isCodeChallenge('short')).toBe(false);
    expect(isCodeChallenge('a'.repeat(129))).toBe(false);
    expect(isCodeChallenge(`${'a'.repeat(43)} `)).toBe(false);
  });
});

describe('redirect URIs', () => {
  it('accepts https, loopback http and private-use schemes with a dot', () => {
    expect(redirectKind('https://app.example.com/cb')).toBe('https');
    expect(redirectKind('http://127.0.0.1:33418/callback')).toBe('loopback');
    expect(redirectKind('http://[::1]/cb')).toBe('loopback');
    expect(redirectKind('http://localhost:6274/oauth/callback')).toBe('loopback');
    expect(redirectKind('com.example.app:/oauth2redirect')).toBe('private-use');
  });

  it('refuses everything else', () => {
    for (const bad of [
      'http://app.example.com/cb',
      'http://127.0.0.2/cb',
      'https://user:pw@app.example.com/cb',
      'https://app.example.com/cb#frag',
      'https://app.example.com/c b',
      'https://app.example.com/\u0000',
      'javascript:alert(1)',
      'myapp:/cb',
      'data:text/html,x',
      'file:///etc/passwd',
      '/relative/cb',
      `https://app.example.com/${'a'.repeat(512)}`,
      '',
      42,
    ]) {
      expect(isValidRedirectUri(bad), String(bad)).toBe(false);
    }
  });

  it('matches exactly, and loopback whatever its port', () => {
    const registered = ['https://app.example.com/cb', 'http://127.0.0.1/callback'];
    expect(matchRedirectUri(registered, 'https://app.example.com/cb')).toBe(true);
    expect(matchRedirectUri(registered, 'https://app.example.com/cb/')).toBe(false);
    expect(matchRedirectUri(registered, 'https://app.example.com/cb?x=1')).toBe(false);
    expect(matchRedirectUri(registered, 'http://127.0.0.1:51234/callback')).toBe(true);
    expect(matchRedirectUri(registered, 'http://127.0.0.1:51234/other')).toBe(false);
    expect(matchRedirectUri(registered, 'http://localhost:51234/callback')).toBe(false);
    expect(matchRedirectUri(['https://app.example.com:8443/cb'], 'https://app.example.com/cb')).toBe(false);
    expect(matchRedirectUri(registered, 'https://evil.example/cb')).toBe(false);
  });

  it('shows the host, or the scheme of a private-use URI', () => {
    expect(redirectDisplayHost('https://app.example.com/cb')).toBe('app.example.com');
    expect(redirectDisplayHost('http://127.0.0.1:5000/cb')).toBe('127.0.0.1:5000');
    expect(redirectDisplayHost('com.example.app:/cb')).toBe('com.example.app:');
  });
});

describe('resources', () => {
  it('maps a workspace resource to its name', () => {
    expect(workspaceResource(ISSUER, 'default')).toBe(`${ISSUER}/mcp/default`);
    expect(workspaceFromResource(ISSUER, `${ISSUER}/mcp/default`)).toBe('default');
    expect(workspaceFromResource(ISSUER, `${ISSUER}/mcp/team-a/`)).toBe('team-a');
  });

  it('refuses another host, path, query, fragment or an invalid name', () => {
    for (const bad of [
      'https://evil.example/mcp/default',
      `${ISSUER}/mcp/`,
      `${ISSUER}/mcp/default//`,
      `${ISSUER}/mcp/default?x=1`,
      `${ISSUER}/mcp/default#x`,
      `${ISSUER}/mcp/Default`,
      `${ISSUER}/mcp/a/b`,
      `${ISSUER}/mcp/../admin`,
      `${ISSUER}/admin/v1`,
      `${ISSUER}.evil.example/mcp/default`,
      `${ISSUER}:443/mcp/default`,
      42,
    ]) {
      expect(workspaceFromResource(ISSUER, bad), String(bad)).toBeUndefined();
    }
  });
});

describe('discovery documents', () => {
  it('describes the authorization server', () => {
    const off = authorizationServerMetadata(ISSUER, { dcr: false, cimd: false });
    expect(off['issuer']).toBe(ISSUER);
    expect(off['registration_endpoint']).toBeUndefined();
    expect(off['client_id_metadata_document_supported']).toBe(false);
    expect(off['code_challenge_methods_supported']).toEqual(['S256']);
    expect(off['authorization_response_iss_parameter_supported']).toBe(true);
    const on = authorizationServerMetadata(ISSUER, { dcr: true, cimd: true });
    expect(on['registration_endpoint']).toBe(`${ISSUER}/oauth/register`);
    expect(on['client_id_metadata_document_supported']).toBe(true);
  });

  it('describes a workspace as a protected resource and challenges with its metadata URL', () => {
    expect(protectedResourceMetadata(ISSUER, 'default')).toEqual({
      resource: `${ISSUER}/mcp/default`,
      authorization_servers: [ISSUER],
      scopes_supported: ['mcp'],
      bearer_methods_supported: ['header'],
    });
    expect(bearerChallenge(ISSUER, 'default', false)).toBe(
      `Bearer resource_metadata="${ISSUER}/.well-known/oauth-protected-resource/mcp/default", scope="mcp"`,
    );
    expect(bearerChallenge(ISSUER, 'default', true)).toMatch(/, error="invalid_token"$/);
  });
});
