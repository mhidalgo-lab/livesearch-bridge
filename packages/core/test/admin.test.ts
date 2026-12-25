// SPDX-License-Identifier: Apache-2.0
// The admin read tier (ADR-0020): credential, signer, client, registry selection and whoami, against the fake admin API.
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  ADMIN_TOKEN_RENEW_MARGIN_S,
  AdminKeyTooSmallError,
  AdminTokenCache,
  adminHeaders,
  adminProblems,
  type Clock,
  createBudget,
  DEFAULT_GROUPS,
  defineDocument,
  defineTool,
  describeScope,
  documents,
  ErrorCode,
  importAdminPrivateKey,
  LbError,
  type Limiter,
  type LimiterSource,
  queryAdmin,
  queryLiveSearch,
  ResponseCache,
  requireAdminScope,
  ScopeSet,
  Secret,
  scopeProblems,
  systemClock,
  type ToolDefinition,
  ToolRegistry,
} from '../src/index.ts';
import { whoami } from '../src/tools/core/whoami.ts';
import {
  AdminFieldError,
  adminTestKeys,
  FAKE_ADMIN_API_KEY,
  FAKE_ENVIRONMENT_ID,
  FAKE_STORE,
  FakeLiveSearch,
  testAdminScope,
  testContext,
  testOptimizerScope,
  testScope,
} from './harness/index.ts';

const noSleep = { sleep: async () => undefined, jitter: () => 0 };

const SYNONYMS = defineDocument<
  {
    synonyms: { synonymsGroups: Array<{ id: string; type: string; anchor: string | null; terms: string[] }> };
  },
  Record<string, never>
>('query LbTestAdminSynonyms { synonyms { synonymsGroups { id type anchor terms } } }', { api: 'admin' });
const SYNONYMS_CACHED = defineDocument<{ synonyms: unknown }, Record<string, never>>(
  'query LbTestAdminSynonymsCached { synonyms { synonymsGroups { id } } }',
  { api: 'admin', cache: 'metadata' },
);
const ANALYTICS = defineDocument<{ analytics: { summary: { uniqueSearches: number } } }, { start: string }>(
  'query LbTestAdminAnalytics($start: String!) { analytics(input: { timeframeInput: { start: $start } }) { summary { uniqueSearches } } }',
  { api: 'admin' },
);
const MIXED = defineDocument<{ synonyms: unknown; queryRules: unknown }, Record<string, never>>(
  'query LbTestAdminMixed { synonyms { synonymsGroups { id } } queryRules { queryRules { id } } }',
  { api: 'admin' },
);

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    return e instanceof LbError ? e.code : 'not-lb';
  }
  return 'no-error';
}

async function lbError(p: Promise<unknown>): Promise<LbError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof LbError) return e;
  }
  throw new Error('expected an LbError');
}

const b64 = (text: string) =>
  Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
const fixedClock = (start: number): Clock & { at: number } => {
  const c = { at: start, now: () => c.at };
  return c;
};

describe('admin signer', () => {
  it('signs an RS256 JWT with only our claims, verifiable with the public key', async () => {
    const scope = await testAdminScope();
    const clock = fixedClock(1_800_000_000_000);
    const token = await new AdminTokenCache().token('c1', scope.admin as never, clock);
    const [h, c, s] = token.split('.') as [string, string, string];
    expect(JSON.parse(new TextDecoder().decode(b64(h)))).toEqual({ alg: 'RS256', typ: 'JWT' });
    expect(JSON.parse(new TextDecoder().decode(b64(c)))).toEqual({ iat: 1_800_000_000, exp: 1_800_000_300 });
    const ok = await crypto.subtle.verify(
      'RSASSA-PKCS1-v1_5',
      (await adminTestKeys()).publicKey,
      b64(s) as never,
      new TextEncoder().encode(`${h}.${c}`),
    );
    expect(ok).toBe(true);
    expect(token).not.toMatch(/[+/=]/);
  });

  it('reuses the token until 60 seconds before exp, then signs a new one; imports the key once', async () => {
    const scope = await testAdminScope();
    const admin = scope.admin as NonNullable<typeof scope.admin>;
    const clock = fixedClock(1_800_000_000_000);
    const spy = vi.spyOn(crypto.subtle, 'importKey');
    try {
      const cache = new AdminTokenCache();
      const first = await cache.token('c1', admin, clock);
      clock.at += (300 - ADMIN_TOKEN_RENEW_MARGIN_S - 1) * 1000;
      expect(await cache.token('c1', admin, clock)).toBe(first);
      clock.at += 2000;
      const renewed = await cache.token('c1', admin, clock);
      expect(renewed).not.toBe(first);
      expect(spy.mock.calls.filter((c) => c[0] === 'pkcs8')).toHaveLength(1);
      const key = spy.mock.calls.find((c) => c[0] === 'pkcs8');
      expect(key?.[4]).toEqual(['sign']);
      expect(key?.[3]).toBe(false); // not extractable
    } finally {
      spy.mockRestore();
    }
  });

  it('keeps credentials apart and bounds the cache', async () => {
    const scope = await testAdminScope();
    const admin = scope.admin as NonNullable<typeof scope.admin>;
    const clock = fixedClock(1_800_000_000_000);
    const cache = new AdminTokenCache(2);
    await cache.token('a', admin, clock);
    await cache.token('b', admin, clock);
    await cache.token('c', admin, clock);
    expect(cache.size).toBe(2);
    // A replaced API key under the same id does not reuse the old entry.
    const other = { ...admin, apiKey: new Secret('another-admin-api-key-0002') };
    const t1 = await new AdminTokenCache().token('x', admin, clock);
    const shared = new AdminTokenCache();
    expect(await shared.token('x', admin, clock)).toBe(t1);
    await shared.token('x', other, clock);
    expect(shared.size).toBe(2);
  });

  it('evicts the least recently used credential, not the oldest inserted', async () => {
    const scope = await testAdminScope();
    const admin = scope.admin as NonNullable<typeof scope.admin>;
    const clock = fixedClock(1_800_000_000_000);
    const cache = new AdminTokenCache(2);
    const a1 = await cache.token('a', admin, clock);
    await cache.token('b', admin, clock);
    await cache.token('a', admin, clock); // a is now the most recently used
    await cache.token('c', admin, clock); // evicts b, not a
    expect(cache.size).toBe(2);
    const importSpy = vi.spyOn(crypto.subtle, 'importKey');
    try {
      expect(await cache.token('a', admin, clock)).toBe(a1);
      expect(importSpy).not.toHaveBeenCalled();
      await cache.token('b', admin, clock);
      expect(importSpy).toHaveBeenCalledTimes(1);
    } finally {
      importSpy.mockRestore();
    }
  });

  it('refuses a key that is not PKCS#8 with an LbError that never echoes it', async () => {
    const scope = await testAdminScope();
    const admin = scope.admin as NonNullable<typeof scope.admin>;
    const pkcs1 = new Secret(
      `${'-'.repeat(5)}BEGIN RSA PRIVATE KEY${'-'.repeat(5)}\nAAAA\n${'-'.repeat(5)}END RSA PRIVATE KEY${'-'.repeat(5)}\n`,
    );
    const err = await lbError(new AdminTokenCache().token('x', { ...admin, privateKey: pkcs1 }, systemClock));
    expect(err.code).toBe(ErrorCode.ConfigMissing);
    expect(err.hint).toMatch(/pkcs8 -topk8/);
    const rsa = new Secret(admin.privateKey.reveal().replace(/\n[A-Za-z0-9+/=]{64}\n/, '\nAAAA\n'));
    expect(await code(new AdminTokenCache().token('y', { ...admin, privateKey: rsa }, systemClock))).toBe(
      ErrorCode.ConfigMissing,
    );
  });
});

describe('admin credential and scope', () => {
  it('describeScope shows presence and gateway, never the key', async () => {
    const scope = await testAdminScope({}, { gateway: 'sandbox' });
    const text = JSON.stringify(describeScope(scope));
    expect(describeScope(scope)['admin']).toBe('set (sandbox gateway)');
    expect(describeScope(scope)['admin']).not.toContain(new Secret(FAKE_ADMIN_API_KEY).hint());
    expect(text).not.toContain(FAKE_ADMIN_API_KEY);
    expect(text).not.toContain('PRIVATE');
    expect(describeScope(testScope())['admin']).toBe('not set');
  });

  it('validates the credential and refuses one on an optimizer scope', async () => {
    const scope = await testAdminScope();
    const { credentialId: _c, ...raw } = scope;
    expect(scopeProblems(raw)).toEqual([]);
    const admin = scope.admin as NonNullable<typeof scope.admin>;
    expect(adminProblems({ ...admin, apiKey: new Secret('short') })).toEqual([
      expect.stringMatching(/API key/),
    ]);
    expect(adminProblems({ ...admin, gateway: 'beta' as never })).toEqual([expect.stringMatching(/gateway/)]);
    expect(adminProblems({ ...admin, privateKey: new Secret('not a pem') })).toEqual([
      expect.stringMatching(/PEM/),
    ]);
    const { credentialId: _o, ...optimizer } = testOptimizerScope();
    expect(scopeProblems({ ...optimizer, admin } as never)).toEqual([
      expect.stringMatching(/Optimizer.*admin/),
    ]);
  });

  it('refuses to sign with an RSA key below 2048 bits, which WebCrypto would import', async () => {
    const pair = (await crypto.subtle.generateKey(
      {
        name: 'RSASSA-PKCS1-v1_5',
        modulusLength: 1024,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: 'SHA-256',
      },
      true,
      ['sign', 'verify'],
    )) as unknown as { privateKey: never };
    const der = new Uint8Array((await crypto.subtle.exportKey('pkcs8', pair.privateKey)) as ArrayBuffer);
    await expect(importAdminPrivateKey(der)).rejects.toBeInstanceOf(AdminKeyTooSmallError);

    const dashes = '-'.repeat(5);
    const body = btoa(String.fromCharCode(...der));
    const pem = `${dashes}BEGIN PRIVATE KEY${dashes}\n${body}\n${dashes}END PRIVATE KEY${dashes}\n`;
    const scope = await testAdminScope();
    const admin = { ...(scope.admin as NonNullable<typeof scope.admin>), privateKey: new Secret(pem) };
    const error = await new AdminTokenCache().token('small', admin, systemClock).catch((e: unknown) => e);
    expect(error).toMatchObject({
      code: ErrorCode.ConfigMissing,
      hint: expect.stringMatching(/fewer than 2048 bits/),
    });
    expect(JSON.stringify(error)).not.toContain(body.slice(0, 40));
  });

  it('ScopeSet.hasAdmin is true only when a commerce scope has a credential', async () => {
    expect(new ScopeSet([testScope(), testOptimizerScope()]).hasAdmin()).toBe(false);
    expect(
      new ScopeSet([
        testScope(),
        await testAdminScope({ name: 'admin1', credentialId: 'scope:a' }),
      ]).hasAdmin(),
    ).toBe(true);
  });

  it('requireAdminScope names the scope and how to configure it', async () => {
    const err = await lbError(Promise.resolve().then(() => requireAdminScope(testScope(), 'list_synonyms')));
    expect(err.code).toBe(ErrorCode.InputInvalid);
    expect(err.message).toMatch(/scope "default"/);
    expect(err.hint).toMatch(/LB_ADMIN_PRIVATE_KEY_FILE/);
    expect(await code(Promise.resolve().then(() => requireAdminScope(testOptimizerScope(), 'x')))).toBe(
      ErrorCode.InputInvalid,
    );
    const ok = await testAdminScope();
    expect(requireAdminScope(ok, 'x').admin.gateway).toBe('production');
  });
});

describe('queryAdmin', () => {
  it('sends exactly the ADR-0020 headers, to the fixed admin endpoint, with a valid signature', async () => {
    const fake = new FakeLiveSearch();
    const scope = await testAdminScope();
    const ctx = testContext({ fetch: fake.fetch, scopes: [scope] });
    const r = await queryAdmin(ctx, scope, SYNONYMS, {}, noSleep);
    expect(r.data.synonyms.synonymsGroups[0]?.terms).toContain('tent');
    const req = fake.admin.requests[0];
    expect(req?.url).toBe('https://commerce.adobe.io/search-admin/graphql');
    expect(Object.keys(req?.headers ?? {}).sort()).toEqual(
      [
        'accept',
        'content-type',
        'magento-environment-id',
        'magento-store-code',
        'magento-store-view-code',
        'magento-website-code',
        'user-agent',
        'x-api-key',
        'x-gw-signature',
        'x-request-id',
      ].sort(),
    );
    expect(req?.headers['x-api-key']).toBe(FAKE_ADMIN_API_KEY);
    expect(req?.headers['magento-environment-id']).toBe(FAKE_ENVIRONMENT_ID);
    expect(req?.headers['x-gw-signature']).not.toMatch(/^Bearer/i);
    expect(req?.claims).toMatchObject({ exp: expect.any(Number), iat: expect.any(Number) });
    expect(req?.operationName).toBe('LbTestAdminSynonyms');
    expect(fake.requests).toHaveLength(0); // nothing reached the storefront side
  });

  it('uses the sandbox gateway for a sandbox key pair, and the override origin in tests', async () => {
    const fake = new FakeLiveSearch();
    const scope = await testAdminScope({}, { gateway: 'sandbox' });
    const ctx = testContext({ fetch: fake.fetch, scopes: [scope] });
    await queryAdmin(ctx, scope, SYNONYMS, {}, noSleep);
    await queryAdmin(
      { ...ctx, endpointOverride: 'http://127.0.0.1:9/graphql' },
      scope,
      SYNONYMS,
      {},
      noSleep,
    );
    expect(fake.admin.requests.map((r) => r.url)).toEqual([
      'https://commerce-beta.adobe.io/search-admin/graphql',
      'http://127.0.0.1:9/search-admin/graphql',
    ]);
  });

  it('never sends the storefront key to admin, nor the admin credential to the storefront', async () => {
    const fake = new FakeLiveSearch();
    const scope = await testAdminScope();
    const ctx = testContext({ fetch: fake.fetch, scopes: [scope] });
    await queryAdmin(ctx, scope, SYNONYMS, {}, noSleep);
    await queryLiveSearch(ctx, scope, documents.PRODUCT_SEARCH_CATALOG, { phrase: 'tent' }, noSleep);
    const admin = JSON.stringify(fake.admin.requests[0]?.headers);
    expect(admin).not.toContain('lb-test-public-api-key');
    expect(admin.toLowerCase()).not.toContain('magento-customer-group');
    const storefront = fake.requests[0]?.headers ?? {};
    expect(JSON.stringify(storefront)).not.toContain(FAKE_ADMIN_API_KEY);
    expect(storefront['x-gw-signature']).toBeUndefined();
    expect(storefront['x-api-key']).toBe('lb-test-public-api-key-0001');
  });

  it('pins the environment to the scope configuration, whatever the variables hold', async () => {
    const fake = new FakeLiveSearch();
    const scope = await testAdminScope();
    const ctx = testContext({ fetch: fake.fetch, scopes: [scope] });
    await queryAdmin(
      ctx,
      scope,
      ANALYTICS,
      { start: '2026-01-01', environmentId: 'elsewhere-0000' } as never,
      noSleep,
    );
    expect(fake.admin.requests[0]?.headers['magento-environment-id']).toBe(FAKE_ENVIRONMENT_ID);
  });

  it('refuses the wrong kind of document, a scope without a credential and anything that is not a query', async () => {
    const fake = new FakeLiveSearch();
    const scope = await testAdminScope();
    const ctx = testContext({ fetch: fake.fetch, scopes: [scope] });
    expect(await code(queryAdmin(ctx, scope, documents.CATEGORIES_TREE as never, {}, noSleep))).toBe(
      ErrorCode.Internal,
    );
    expect(await code(queryLiveSearch(ctx, scope, SYNONYMS as never, {} as never, noSleep))).toBe(
      ErrorCode.Internal,
    );
    expect(await code(queryAdmin(ctx, testScope(), SYNONYMS, {}, noSleep))).toBe(ErrorCode.InputInvalid);
    expect(() => defineDocument('mutation LbTestAdminWrite { synonyms { id } }', { api: 'admin' })).toThrow(
      /only reads/,
    );
    const forged = { ...SYNONYMS, query: 'mutation LbTestForged { synonyms { id } }' };
    expect(await code(queryAdmin(ctx, scope, forged, {}, noSleep))).toBe(ErrorCode.Internal);
    // A hand-built document is refused even when it starts with a query and hides a mutation after it.
    const handBuilt = { api: 'admin', name: 'A', query: 'query A{a} mutation B{b}', cache: 'none' };
    expect(await code(queryAdmin(ctx, scope, handBuilt as never, {}, noSleep))).toBe(ErrorCode.Internal);
    expect(fake.admin.requests).toHaveLength(0);
    expect(fake.admin.refusedMutations).toEqual([]);
  });

  it('the fake refuses a mutation it is sent', async () => {
    const fake = new FakeLiveSearch();
    const scope = await testAdminScope();
    const ctx = testContext({ fetch: fake.fetch, scopes: [scope] });
    const headers = await adminHeaders(ctx, scope as never, 'req-1');
    const res = await fake.fetch('https://commerce.adobe.io/search-admin/graphql', {
      method: 'POST',
      headers,
      body: JSON.stringify({ query: 'mutation Evil { synonyms { id } }', operationName: 'Evil' }),
    });
    expect(res.status).toBe(400);
    expect(fake.admin.refusedMutations).toEqual(['Evil']);
  });

  it('maps HTTP 403 to LB_UPSTREAM_FORBIDDEN listing the causes the gateway does not tell apart', async () => {
    const fake = new FakeLiveSearch();
    const scope = await testAdminScope({}, { apiKey: new Secret('not-the-registered-key-1') });
    const ctx = testContext({ fetch: fake.fetch, scopes: [scope] });
    const err = await lbError(queryAdmin(ctx, scope, SYNONYMS, {}, noSleep));
    expect(err.code).toBe(ErrorCode.UpstreamForbidden);
    expect(err.hint).toMatch(/key pair/);
    expect(err.hint).toMatch(/gateway/);
    expect(err.hint).toMatch(/clock/);
    expect(err.hint).toMatch(/project/);
    expect(JSON.stringify(err)).not.toContain('not-the-registered-key-1');
    expect(fake.admin.requests).toHaveLength(1); // not retried
  });

  it('treats an expired token like the gateway does: 403', async () => {
    const future = Date.now() / 1000 + 3600;
    const fake = new FakeLiveSearch({ admin: { now: () => future } });
    const scope = await testAdminScope();
    const ctx = testContext({ fetch: fake.fetch, scopes: [scope] });
    expect(await code(queryAdmin(ctx, scope, SYNONYMS, {}, noSleep))).toBe(ErrorCode.UpstreamForbidden);
  });

  it('maps "Unknown environment" on HTTP 200 to a rejected environment id', async () => {
    const fake = new FakeLiveSearch();
    const scope = await testAdminScope({ environmentId: 'some-other-space-0001' });
    const ctx = testContext({ fetch: fake.fetch, scopes: [scope] });
    const err = await lbError(queryAdmin(ctx, scope, SYNONYMS, {}, noSleep));
    expect(err.code).toBe(ErrorCode.UpstreamRejected);
    expect(err.message).toMatch(/environment id/);
    expect(err.hint).toMatch(/environment id/);
  });

  it('maps "Authorization failed" to the other gateway suggestion, and validation errors to rejected input', async () => {
    const fake = new FakeLiveSearch();
    fake.admin.setAnswer('synonyms', new AdminFieldError('Authorization failed'));
    const scope = await testAdminScope();
    const ctx = testContext({ fetch: fake.fetch, scopes: [scope] });
    const auth = await lbError(queryAdmin(ctx, scope, SYNONYMS, {}, noSleep));
    expect(auth.code).toBe(ErrorCode.UpstreamRejected);
    expect(auth.hint).toMatch(/gateway: sandbox/);
    const sandbox = await testAdminScope({}, { gateway: 'sandbox' });
    expect((await lbError(queryAdmin(ctx, sandbox, SYNONYMS, {}, noSleep))).hint).toMatch(
      /gateway: production/,
    );

    const wrongStore = await testAdminScope({ storeViewCode: 'nope' });
    const bad = await lbError(
      queryAdmin(ctx, wrongStore, MIXED, {}, noSleep).catch((e) => Promise.reject(e)),
    );
    expect(bad.code).toBe(ErrorCode.UpstreamRejected);
    expect(bad.hint).toMatch(/store/);
    // Upstream text stays in details, not in the message or hint.
    expect(JSON.stringify(bad.details)).toMatch(/Validation error/);
    expect(bad.message).not.toMatch(/Validation error/);
  });

  it('returns partial data with the field errors as warnings', async () => {
    const fake = new FakeLiveSearch();
    fake.admin.setAnswer('queryRules', new AdminFieldError('Something odd upstream'));
    const scope = await testAdminScope();
    const ctx = testContext({ fetch: fake.fetch, scopes: [scope] });
    const r = await queryAdmin(ctx, scope, MIXED, {}, noSleep);
    expect(r.data.queryRules).toBeNull();
    expect(r.warnings[0]?.message).toBe('Something odd upstream');
  });

  it('spends budget per attempt, retries 503, and keys the limiter by the admin credential', async () => {
    const fake = new FakeLiveSearch({ admin: { failFirst: 2 } });
    const scope = await testAdminScope();
    const ids: string[] = [];
    const ctx = testContext({ fetch: fake.fetch, scopes: [scope] });
    const limiters: LimiterSource = {
      for(id) {
        ids.push(id);
        const l: Limiter = { run: (task) => task() };
        return l;
      },
    };
    const wired = { ...ctx, services: { ...ctx.services, limiters }, budget: createBudget(10) };
    const r = await queryAdmin(wired, scope, SYNONYMS, {}, noSleep);
    expect(r.attempts).toBe(3);
    expect(wired.budget.used).toBe(3);
    await queryLiveSearch(wired, scope, documents.PRODUCT_SEARCH_CATALOG, { phrase: 'x' }, noSleep);
    expect(new Set(ids)).toEqual(new Set(['scope:default:admin', 'scope:default']));
    // The budget is a ceiling for admin calls too.
    const tight = { ...wired, budget: createBudget(1) };
    const failing = new FakeLiveSearch({ admin: { status: 503 } });
    const t = { ...tight, services: { ...tight.services, fetch: failing.fetch } };
    expect(await code(queryAdmin(t, scope, SYNONYMS, {}, noSleep))).toBe(ErrorCode.UpstreamUnavailable);
    expect(t.budget.used).toBe(1);
  });

  it('caches by admin credential: the same key hits, another key pair does not share entries', async () => {
    const fake = new FakeLiveSearch({
      admin: { apiKeys: [FAKE_ADMIN_API_KEY, 'second-admin-api-key-0002'] },
    });
    const cache = new ResponseCache({ maxEntries: 10, maxBytes: 1_000_000, clock: systemClock });
    const a = await testAdminScope();
    const ctx = testContext({ fetch: fake.fetch, scopes: [a], responseCache: cache });
    await queryAdmin(ctx, a, SYNONYMS_CACHED, {}, noSleep);
    const again = await queryAdmin(ctx, a, SYNONYMS_CACHED, {}, noSleep);
    expect(again.attempts).toBe(0);
    expect(fake.admin.requests).toHaveLength(1);
    const b = await testAdminScope({}, { apiKey: new Secret('second-admin-api-key-0002') });
    await queryAdmin(ctx, b, SYNONYMS_CACHED, {}, noSleep);
    expect(fake.admin.requests).toHaveLength(2);
  });

  it('reuses a signed token across calls when the host shares a cache', async () => {
    const fake = new FakeLiveSearch();
    const scope = await testAdminScope();
    const adminTokens = new AdminTokenCache();
    const ctx = testContext({ fetch: fake.fetch, scopes: [scope], adminTokens });
    await queryAdmin(ctx, scope, SYNONYMS, {}, noSleep);
    await queryAdmin(ctx, scope, SYNONYMS, {}, noSleep);
    const [t1, t2] = fake.admin.requests.map((r) => r.headers['x-gw-signature']);
    expect(t1).toBe(t2);
  });

  it('never puts the key, the private key or the token in a log line or an error', async () => {
    const lines: string[] = [];
    const fake = new FakeLiveSearch({ admin: { status: 403 } });
    const scope = await testAdminScope();
    const base = testContext({ fetch: fake.fetch, scopes: [scope] });
    const log = (..._a: unknown[]) => lines.push(JSON.stringify(_a));
    const logger = { debug: log, info: log, warn: log, error: log, child: () => logger } as never;
    const err = await lbError(queryAdmin({ ...base, logger }, scope, SYNONYMS, {}, noSleep));
    const all = lines.join('\n') + JSON.stringify(err) + String(err.message);
    const token = fake.admin.requests[0]?.headers['x-gw-signature'] ?? 'missing';
    for (const secret of [
      FAKE_ADMIN_API_KEY,
      token,
      (scope.admin as NonNullable<typeof scope.admin>).privateKey.reveal().slice(40, 80),
    ])
      expect(all).not.toContain(secret);
  });
});

describe('registry and selection', () => {
  const adminTool: ToolDefinition = defineTool({
    name: 'list_test_admin',
    title: 'Test admin tool',
    description: 'An admin read tool used by the registry tests only.',
    kind: 'read',
    group: 'admin',
    cost: 1,
    inputSchema: z.object({}),
    async handler() {
      return { text: 'ok' };
    },
  });
  const coreTool: ToolDefinition = { ...adminTool, name: 'list_test_core', group: 'core' };

  it('registers the admin group and refuses any kind but read in it', () => {
    const r = new ToolRegistry().register(adminTool);
    expect(r.get('list_test_admin')?.group).toBe('admin');
    expect(() => new ToolRegistry().register({ ...adminTool, kind: 'write' })).toThrow(
      /only the writes group may write/,
    );
    expect(() => new ToolRegistry().register({ ...adminTool, kind: 'destructive' })).toThrow(
      /only the writes group may write/,
    );
    expect(DEFAULT_GROUPS).not.toContain('admin');
  });

  it('offers admin tools only with the group enabled and an admin credential available', () => {
    const r = new ToolRegistry().register(adminTool).register(coreTool);
    const names = (o: Parameters<ToolRegistry['select']>[0]) => r.select(o).map((t) => t.name);
    expect(names({ groups: ['core', 'admin'], adminAvailable: true })).toEqual([
      'list_test_admin',
      'list_test_core',
    ]);
    expect(names({ groups: ['core', 'admin'], adminAvailable: false })).toEqual(['list_test_core']);
    expect(names({ groups: ['core', 'admin'] })).toEqual(['list_test_core']); // fails closed
    expect(names({ groups: ['core'], adminAvailable: true })).toEqual(['list_test_core']);
    expect(r.hiddenWithoutAdmin({ groups: ['core', 'admin'] }).map((t) => t.name)).toEqual([
      'list_test_admin',
    ]);
    expect(r.hiddenWithoutAdmin({ groups: ['core'] })).toEqual([]);
    expect(r.hiddenWithoutAdmin({ groups: ['core', 'admin'], adminAvailable: true })).toEqual([]);
  });
});

describe('whoami', () => {
  it('reports per scope whether an admin credential is set and its gateway, and explains hidden admin tools', async () => {
    const fake = new FakeLiveSearch();
    const withAdmin = await testAdminScope(
      { name: 'ops', credentialId: 'scope:ops' },
      { gateway: 'sandbox' },
    );
    const withWrites = await testAdminScope(
      { name: 'edit', credentialId: 'scope:edit' },
      { gateway: 'sandbox', writes: true },
    );
    const ctx = {
      ...testContext({ fetch: fake.fetch, scopes: [testScope(), withAdmin, withWrites] }),
      hiddenWithoutAdmin: ['list_synonyms'],
    };
    const r = await whoami.handler({ scope: 'ops', probe: false } as never, ctx);
    const structured = r.structured as {
      scopes: Array<{ name: string; admin: string }>;
      scope: Record<string, string>;
      hiddenWithoutAdmin: string[];
    };
    expect(structured.scopes.map((s) => [s.name, s.admin])).toEqual([
      ['default', 'not set'],
      ['ops', 'set (sandbox gateway)'],
      ['edit', 'set (sandbox gateway, writes allowed)'],
    ]);
    expect(structured.scope['admin']).toBe('set (sandbox gateway)');
    expect(structured.scope['admin']).not.toContain(new Secret(FAKE_ADMIN_API_KEY).hint());
    expect(structured.hiddenWithoutAdmin).toEqual(['list_synonyms']);
    expect(r.text).toMatch(/no scope has an admin credential/);
    expect(r.text).not.toContain(FAKE_ADMIN_API_KEY);
    expect(r.text).not.toContain('PRIVATE KEY');
    expect(FAKE_STORE.storeCode).toBeDefined();
  });
});
