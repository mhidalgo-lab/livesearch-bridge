// SPDX-License-Identifier: Apache-2.0
// Property-based tests of the parsers of tokens, sealed values, transfer bundles and OAuth input (docs/dev/testing.md
// "Fuzzing").
import * as fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import {
  anyJson,
  anyText,
  base64,
  FOREIGN_HOSTS,
  FUZZ_TIMEOUT_MS,
  runs,
} from '../../core/test/harness/fuzz.ts';
import {
  allowListedFetch,
  authenticate,
  authenticateClient,
  authorizationCodeRedirect,
  authorizationErrorRedirect,
  checkClientIdUrl,
  cleanClientName,
  constantTimeEqual,
  generateToken,
  generateTransferKey,
  IdentityConfigError,
  identitySettingsFromEnv,
  isPublicDnsHost,
  isPublicIpAddress,
  isValidRedirectUri,
  KeyRing,
  MasterKeyError,
  matchRedirectUri,
  open,
  openTransfer,
  openWithPassphrase,
  parseMasterKeys,
  parseOAuthToken,
  parseToken,
  precheckAuthorizationRequest,
  readClientCredentials,
  SealError,
  safeNext,
  seal,
  sealTransfer,
  sealWithPassphrase,
  TransferError,
  validateAuthorizationRequest,
  validateClientMetadataDocument,
  validateRegistration,
  workspaceFromResource,
} from '../src/index.ts';

vi.setConfig({ testTimeout: FUZZ_TIMEOUT_MS });

const ISSUER = 'https://bridge.example.com';
const LOOPBACK = ['localhost', '127.0.0.1', '[::1]'];

/** URLs around the edges of the redirect and client id rules. */
const urlish = fc.oneof(
  anyText(),
  fc.webUrl({ withFragments: true, withQueryParameters: true }),
  fc
    .tuple(
      fc.constantFrom(
        'https://',
        'http://',
        'HTTPS://',
        'https:',
        'https:\\\\',
        'javascript:',
        'data:',
        'com.example.app:/',
        'com.example.app://',
        'http.s://',
        'a.javascript:',
      ),
      fc.oneof(
        fc.constantFrom(
          'client.example.com',
          'bridge.example.com',
          'localhost:8080',
          '127.0.0.1',
          '[::1]:1',
          'user:pw@client.example.com',
          ...FOREIGN_HOSTS,
        ),
        anyText(12),
      ),
      fc.oneof(
        fc.webPath(),
        fc.constantFrom('/a/../b', '/%2e%2e/b', '/cb?x=1', '/#f', '\\evil'),
        anyText(12),
      ),
    )
    .map((p) => p.join('')),
);

describe('tokens', () => {
  it('only the exact shape is a token, and only the stored digest signs in', async () => {
    const good = await generateToken();
    const row = {
      token: { id: 't', hash: good.hash, revokedAt: null, expiresAt: 10, scope: 'mcp' },
      user: { disabledAt: null, role: 'member' },
      issuerTrusted: true,
    };
    const storage = { findTokenByPrefix: async () => row, touchToken: async () => undefined } as never;
    expect((await authenticate(storage, `Bearer ${good.token}`, 1)).ok).toBe(true);
    const near = fc
      .tuple(fc.integer({ min: 0, max: good.token.length }), fc.integer({ min: 0, max: 3 }), anyText(4))
      .map(([at, drop, add]) => good.token.slice(0, at) + add + good.token.slice(at + drop));
    await fc.assert(
      fc.asyncProperty(
        fc.oneof(near, anyText(80)),
        fc.constantFrom('Bearer ', 'bearer ', 'Bearer  ', '', 'Basic '),
        async (text, scheme) => {
          for (const prefix of [parseToken(text), parseOAuthToken(text)?.prefix])
            if (prefix !== undefined) expect(prefix).toMatch(/^[a-z2-7]{8}$/);
          const result = await authenticate(storage, scheme + text, 1);
          if (result.ok) expect(text).toBe(good.token);
        },
      ),
      runs(1000),
    );
  });

  it('the constant-time comparison is equality', () => {
    fc.assert(
      fc.property(anyText(12), anyText(12), (a, b) => {
        expect(constantTimeEqual(a, b)).toBe(a === b);
        expect(constantTimeEqual(a, a)).toBe(true);
      }),
      runs(1000),
    );
  });

  it('master key text gives 32-byte keys or an error that repeats none of it', () => {
    const key = fc.uint8Array({ minLength: 30, maxLength: 34 }).map((b) => base64(b));
    fc.assert(
      fc.property(
        fc.array(fc.oneof(key, anyText(50)), { maxLength: 4 }),
        fc.constantFrom(',', '\n', '\r\n', ' '),
        (parts, sep) => {
          try {
            for (const k of parseMasterKeys(parts.join(sep))) expect(k).toHaveLength(32);
          } catch (error) {
            expect(error).toBeInstanceOf(MasterKeyError);
            for (const p of parts) if (p.length > 30) expect((error as Error).message).not.toContain(p);
          }
        },
      ),
      runs(500),
    );
  });
});

describe('sealed values and bundles', () => {
  /** A copy with one character replaced, inserted or removed. */
  const damage = (text: string, at: number, how: number, ch: string): string => {
    const i = at % (text.length + 1);
    return text.slice(0, i) + (how === 1 ? '' : ch) + text.slice(how === 2 ? i : i + 1);
  };
  const edit = fc.tuple(fc.nat(), fc.nat({ max: 2 }), fc.constantFrom('A', '.', '-', '=', 'é', '0'));

  it('a damaged or foreign sealed value never opens', async () => {
    const ring = await KeyRing.fromKeys([crypto.getRandomValues(new Uint8Array(32))]);
    const sealed = await seal(ring, 'storefront-key', 'row', 'plaintext-value');
    const last = sealed.length - 1;
    await fc.assert(
      fc.asyncProperty(
        fc.oneof(
          edit.map(([a, h, c]) => damage(sealed, a, h, c)),
          anyText(80),
        ),
        async (text) => {
          // The unused low bits of the last base64 character do not change the bytes.
          if (text.slice(0, last) === sealed.slice(0, last) && text.length === sealed.length) return;
          await expect(open(ring, 'storefront-key', 'row', text)).rejects.toBeInstanceOf(SealError);
        },
      ),
      runs(500),
    );
    await fc.assert(
      fc.asyncProperty(anyText(20), async (record) => {
        fc.pre(record !== '' && record !== 'row');
        await expect(open(ring, 'storefront-key', record, sealed)).rejects.toBeInstanceOf(SealError);
      }),
      runs(100),
    );
  });

  it('a transfer bundle of any shape opens unchanged or fails with our error', async () => {
    const key = generateTransferKey();
    const bundle = (await sealTransfer('{"a":1}', key)) as unknown as Record<string, unknown>;
    const field = fc.constantFrom('format', 'version', 'alg', 'nonce', 'ciphertext', 'extra', '__proto__');
    await fc.assert(
      fc.asyncProperty(
        fc.oneof(
          anyJson(),
          fc.tuple(field, anyJson(1)).map(([k, v]) => ({ ...bundle, [k]: v })),
        ),
        async (value) => {
          await expect(openTransfer(value, key)).rejects.toBeInstanceOf(TransferError);
        },
      ),
      runs(500),
    );
  });

  it('a passphrase bundle never asks for more work than the limits, and its header cannot be changed', async () => {
    const derived = crypto.getRandomValues(new Uint8Array(32));
    const asked: Array<{ n: number; r: number; p: number }> = [];
    const derive = async (_salt: Uint8Array, params: { n: number; r: number; p: number }) => {
      asked.push(params);
      return derived;
    };
    const bundle = (await sealWithPassphrase('{"a":1}', derive)) as unknown as Record<string, unknown>;
    const work = fc.oneof(
      fc.constantFrom(2 ** 14, 2 ** 15, 2 ** 18, 2 ** 19, 2 ** 31, 1.5, -1, Number.NaN),
      anyJson(1),
    );
    const change = fc.oneof(
      fc.tuple(fc.constantFrom('n', 'r', 'p'), work),
      fc.tuple(
        fc.constantFrom('format', 'version', 'alg', 'kdf', 'salt', 'nonce', 'ciphertext', 'x'),
        anyJson(1),
      ),
    );
    await fc.assert(
      fc.asyncProperty(change, async ([k, v]) => {
        fc.pre(v !== bundle[k]);
        await expect(openWithPassphrase({ ...bundle, [k]: v }, derive)).rejects.toBeInstanceOf(TransferError);
      }),
      runs(500),
    );
    for (const a of asked) {
      expect(a.n).toBeLessThanOrEqual(2 ** 18);
      expect(a.r).toBe(8);
      expect(a.p).toBeLessThanOrEqual(2);
    }
  });
});

describe('OAuth input', () => {
  const client = {
    clientId: 'lbc_AAAAAAAAAAAAAAAAAAAAAA',
    kind: 'dcr' as const,
    name: null,
    redirectUris: ['https://client.example.com/cb?k=v', 'http://localhost/cb', 'com.example.app:/cb'],
    authMethod: 'none' as const,
    grantTypes: ['authorization_code' as const],
  };

  it('an accepted redirect URI is https, loopback or a private scheme, printable and without tricks', () => {
    fc.assert(
      fc.property(urlish, (uri) => {
        if (!isValidRedirectUri(uri)) return;
        const u = new URL(uri);
        expect(uri).toMatch(/^[\x21-\x7e]{1,512}$/);
        expect(uri).not.toMatch(/[#\\]/);
        expect(u.username + u.password).toBe('');
        if (u.protocol === 'http:') expect(LOOPBACK).toContain(u.hostname);
        else if (u.protocol !== 'https:') expect(u.protocol).toMatch(/^[a-z0-9+-]+(\.[a-z0-9+-]+)+:$/);
      }),
      runs(1000),
    );
  });

  it('a presented redirect matches a registered one exactly, or a loopback one but for its port', () => {
    fc.assert(
      fc.property(urlish, (uri) => {
        if (!matchRedirectUri(client.redirectUris, uri) || client.redirectUris.includes(uri)) return;
        const u = new URL(uri);
        expect(`${u.protocol}//${u.hostname}${u.pathname}${u.search}`).toBe('http://localhost/cb');
      }),
      runs(1000),
    );
  });

  it('an authorization request only ever answers a registered redirect URI', () => {
    const good: Record<string, string> = {
      response_type: 'code',
      client_id: client.clientId,
      redirect_uri: client.redirectUris[0] as string,
      code_challenge: 'A'.repeat(43),
      code_challenge_method: 'S256',
      state: 's',
      resource: `${ISSUER}/mcp/team`,
      scope: 'mcp',
    };
    const name = fc.constantFrom(...Object.keys(good));
    const change = fc.record({
      set: fc.dictionary(name, fc.oneof(anyText(), urlish), { maxKeys: 2, noNullPrototype: true }),
      drop: fc.array(name, { maxLength: 1 }),
      again: fc.array(fc.tuple(name, anyText(8)), { maxLength: 1 }),
    });
    fc.assert(
      fc.property(change, ({ set, drop, again }) => {
        const params = new URLSearchParams({ ...good, ...set });
        for (const d of drop) params.delete(d);
        for (const [k, v] of again) params.append(k, v);
        const result = validateAuthorizationRequest(params, { issuer: ISSUER, client });
        if (result.kind === 'fatal') return;
        const redirect = result.kind === 'ok' ? result.request.redirectUri : result.redirectUri;
        expect(matchRedirectUri(client.redirectUris, redirect)).toBe(true);
        const state = result.kind === 'ok' ? result.request.state : result.state;
        const extra = { iss: ISSUER, ...(state === undefined ? {} : { state }) };
        const target = new URL(
          result.kind === 'ok'
            ? authorizationCodeRedirect(redirect, { code: 'c', ...extra })
            : authorizationErrorRedirect(redirect, { error: result.error, ...extra }),
        );
        const from = new URL(redirect);
        expect(target.protocol + target.host + target.pathname).toBe(
          from.protocol + from.host + from.pathname,
        );
        expect(target.searchParams.getAll('iss')).toEqual([ISSUER]);
        if (result.kind === 'ok') {
          expect(result.request.workspace).toMatch(/^[a-z][a-z0-9_-]{0,31}$/);
          expect(
            precheckAuthorizationRequest(params, { issuer: ISSUER, looksLikeClientId: () => true }),
          ).toBe(true);
        }
      }),
      runs(1000),
    );
  });

  it('a resource names a workspace of this server or nothing', () => {
    fc.assert(
      fc.property(
        fc.oneof(
          urlish,
          anyText().map((t) => `${ISSUER}/mcp/${t}`),
        ),
        (resource) => {
          const name = workspaceFromResource(ISSUER, resource);
          if (name !== undefined)
            expect([`${ISSUER}/mcp/${name}`, `${ISSUER}/mcp/${name}/`]).toContain(resource);
        },
      ),
      runs(1000),
    );
  });

  it('a client id URL stays on the listed hosts, or on public names', () => {
    fc.assert(
      fc.property(urlish, (id) => {
        const listed = checkClientIdUrl(id, ['client.example.com'], { issuer: ISSUER });
        if (typeof listed !== 'string') {
          expect(listed.host).toBe('client.example.com');
          expect(listed.protocol).toBe('https:');
          expect(listed.href).toBe(id);
        }
        const any = checkClientIdUrl(id, 'any', { issuer: ISSUER });
        if (typeof any !== 'string') {
          expect(any.origin).not.toBe(ISSUER);
          expect(any.username + any.password + any.hash).toBe('');
          expect(isPublicDnsHost(any.hostname)).toBe(true);
        }
      }),
      runs(1000),
    );
  });

  it('registration and metadata documents of any shape are refused or give clean fields', () => {
    const doc = fc.record(
      {
        client_id: fc.constantFrom('https://client.example.com/id', 'x'),
        client_name: fc.oneof(anyText(), anyJson(1)),
        redirect_uris: fc.oneof(
          fc.array(urlish, { maxLength: 3 }),
          fc.constant([...client.redirectUris]),
          anyJson(1),
        ),
        token_endpoint_auth_method: fc.oneof(fc.constantFrom('none', 'client_secret_basic'), anyJson(1)),
        grant_types: fc.oneof(fc.constant(['authorization_code', 'refresh_token']), anyJson(1)),
        response_types: fc.oneof(fc.constant(['code']), anyJson(1)),
        scope: fc.oneof(fc.constant('mcp'), anyJson(1)),
      },
      { requiredKeys: ['redirect_uris'] },
    );
    const check = (name: string | null, uris: readonly string[]) => {
      expect(uris.every(isValidRedirectUri)).toBe(true);
      if (name !== null) expect(name).not.toMatch(/[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\p{Cf}]/u);
    };
    fc.assert(
      fc.property(fc.oneof(doc, anyJson()), (body) => {
        const dcr = validateRegistration(body, { issuer: ISSUER });
        if (dcr.ok) check(dcr.request.name, dcr.request.redirectUris);
        const cimd = validateClientMetadataDocument('https://client.example.com/id', body);
        if (cimd.ok) check(cimd.client.name, cimd.client.redirectUris);
      }),
      runs(1500),
    );
  });

  it('a client name is short, visible and stable', () => {
    fc.assert(
      fc.property(anyText(200), (raw) => {
        const name = cleanClientName(raw);
        if (typeof name !== 'string') return;
        expect([...name].length).toBeLessThanOrEqual(60);
        expect(name.trim()).toBe(name);
        expect(name).not.toBe('');
      }),
      runs(1000),
    );
  });

  it('client credentials of any shape parse or fail, and only the right secret authenticates', async () => {
    const basic = fc.tuple(anyText(20), anyText(20)).map(([a, b]) => `Basic ${base64(`${a}:${b}`)}`);
    const stored = { clientId: 'c', authMethod: 'client_secret_basic' as const, secretHash: 'ff'.repeat(32) };
    await fc.assert(
      fc.asyncProperty(
        fc.oneof(basic, anyText(), fc.constant(undefined)),
        fc.array(fc.tuple(fc.constantFrom('client_id', 'client_secret'), anyText(12)), { maxLength: 3 }),
        async (header, form) => {
          const r = readClientCredentials(header, new URLSearchParams(form));
          if (r.ok) {
            expect(r.credentials.clientId).not.toBe('');
            expect(
              await authenticateClient({ ...stored, clientId: r.credentials.clientId }, r.credentials),
            ).toBe(false);
          }
        },
      ),
      runs(1000),
    );
  });
});

describe('addresses, hosts and sign-in settings', () => {
  it('no private address is public, in any notation', () => {
    const inside = fc.oneof(
      fc
        .tuple(fc.constantFrom('10', '127', '0', '224', '255'), fc.nat(255), fc.nat(255), fc.nat(255))
        .map((p) => p.join('.')),
      fc
        .tuple(
          fc.constantFrom('192.168', '169.254', '172.16', '172.31', '100.64', '198.18'),
          fc.nat(255),
          fc.nat(255),
        )
        .map((p) => p.join('.')),
    );
    fc.assert(
      fc.property(inside, (ip) => {
        const [a, b, c, d] = ip.split('.').map(Number) as [number, number, number, number];
        const hex = `${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
        for (const form of [
          ip,
          `::ffff:${ip}`,
          `[::ffff:${hex}]`,
          `::${ip}`,
          `64:ff9b::${ip}`,
          `2002:${hex}::1`,
          `2001:0:${hex}::1`,
          `::FFFF:${hex}%eth0`,
        ])
          expect(isPublicIpAddress(form), form).toBe(false);
      }),
      runs(500),
    );
    fc.assert(
      fc.property(fc.oneof(fc.ipV6(), fc.ipV4(), fc.ipV4Extended(), anyText(40)), (ip) => {
        if (!isPublicIpAddress(ip)) return;
        // Whatever we call public, the URL parser must read as the same kind of address.
        const host = ip.includes(':') ? `[${ip.replace(/^\[|\]$/g, '').replace(/%.*$/, '')}]` : ip;
        expect(new URL(`http://${host}/`).hostname).toMatch(/^(?:\d+\.\d+\.\d+\.\d+|\[[23][0-9a-f:]+\])$/);
      }),
      runs(1000),
    );
  });

  it('an identity request leaves only for a listed host', async () => {
    await fc.assert(
      fc.asyncProperty(urlish, async (url) => {
        const sent: string[] = [];
        const guarded = allowListedFetch(
          async (u, init) => {
            expect(init.redirect).not.toBe('follow');
            sent.push(u);
            return new Response();
          },
          ['client.example.com'],
        );
        await guarded(url, { redirect: 'follow' }).catch(() => undefined);
        for (const u of sent) expect(new URL(u).origin).toBe('https://client.example.com');
      }),
      runs(1000),
    );
  });

  it('a sign-in target is a path of this server, never the API', () => {
    const next = fc.oneof(
      anyText(),
      urlish,
      anyText(20).map((t) => `/admin${t}`),
      fc.constantFrom(
        '/admin/../auth',
        '//evil.example',
        '/admin/v1/users',
        '/admin/x/../v1/users',
        '/admin/%2e%2e/oauth/token',
      ),
    );
    fc.assert(
      fc.property(next, (value) => {
        const u = new URL(safeNext(value), ISSUER);
        expect(u.origin).toBe(ISSUER);
        expect(u.pathname).toMatch(/^\/(?:admin(?:\/|$)|oauth\/authorize$)/);
        expect(u.pathname).not.toMatch(/^\/admin\/v1(?:\/|$)/);
      }),
      runs(1500),
    );
  });

  it('sign-in settings load, are off, or fail naming the setting and never a secret', () => {
    const names = [
      'LB_PUBLIC_URL',
      'LB_GOOGLE_CLIENT_ID',
      'LB_GOOGLE_CLIENT_SECRET',
      'LB_OIDC_ISSUER',
      'LB_OIDC_CLIENT_ID',
      'LB_OIDC_CLIENT_SECRET',
      'LB_CF_ACCESS_TEAM',
      'LB_CF_ACCESS_AUD',
      'LB_LOGIN_ALLOW_EMAILS',
      'LB_LOGIN_ALLOW_DOMAINS',
      'LB_LOGIN_AUTO_PROVISION',
      'LB_PANEL_TOKEN_SIGNIN',
      'LB_OAUTH',
      'LB_OAUTH_CLIENT_METADATA_HOSTS',
      'LB_SESSION_IDLE_MINUTES',
    ];
    const value = fc.oneof(
      anyText(),
      urlish,
      fc.constantFrom('on', 'true', 'member', 'a@example.com', 'example.com', '*', ISSUER),
    );
    fc.assert(
      fc.property(
        fc.dictionary(fc.constantFrom(...names), value, { maxKeys: 6, noNullPrototype: true }),
        (env) => {
          try {
            const s = identitySettingsFromEnv({
              LB_PUBLIC_URL: ISSUER,
              LB_PANEL_TOKEN_SIGNIN: 'on',
              ...env,
              LB_GOOGLE_CLIENT_SECRET: 'CANARY-SECRET',
            });
            if (s !== null) {
              const u = new URL(s.publicUrl);
              expect(u.origin).toBe(s.publicUrl);
              expect(u.protocol === 'https:' || LOOPBACK.includes(u.hostname)).toBe(true);
            }
          } catch (error) {
            expect(error).toBeInstanceOf(IdentityConfigError);
            expect((error as Error).message).not.toContain('CANARY-SECRET');
          }
        },
      ),
      runs(1500),
    );
  });
});
