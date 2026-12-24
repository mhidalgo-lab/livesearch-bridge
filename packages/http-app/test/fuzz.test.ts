// SPDX-License-Identifier: Apache-2.0
// Property-based tests of the HTTP side (docs/dev/testing.md "Fuzzing"): the small parsers, then whole requests with
// arbitrary bodies, headers and paths. No request may end in a 5xx, and no answer or log line may repeat a secret.
import { FailureThrottle } from '@livesearch-bridge/auth';
import * as fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { wellFormed } from '../../core/src/output/text.ts';
import { anyJson, anyText, FOREIGN_HOSTS, FUZZ_TIMEOUT_MS, runs } from '../../core/test/harness/fuzz.ts';
import { AdminError } from '../src/admin/errors.ts';
import { CLIENT_CURSOR_KEY, encodeCursor, pageArgs, USER_CURSOR_KEY } from '../src/admin/paging.ts';
import {
  adminOpenApi,
  allowedHostsFrom,
  allowedOriginsFrom,
  ConfigError,
  clientKey,
  memoryFailureThrottle,
  PASS_THROUGH_HEADERS,
  parsePassThrough,
  webhookHostsFrom,
} from '../src/index.ts';
import { checkWebhookUrl } from '../src/monitors/webhook.ts';
import { type Harness, HOST, nodeTarget } from './harness.ts';
import { SAMPLES } from './isolation-admin-matrix.ts';
import { type OAuthWorld, ORIGIN, oauthWorld } from './oauth-helpers.ts';

vi.setConfig({ testTimeout: FUZZ_TIMEOUT_MS, hookTimeout: FUZZ_TIMEOUT_MS });

const CANARY = 'CANARY-SECRET-7311';

/** A header value `Headers` accepts: visible Latin-1, no line break. */
const headerValue = fc
  .oneof(fc.string({ unit: 'binary-ascii', maxLength: 40 }), anyText(40))
  .map((t) => t.replace(/[^\t\x20-\x7e\x80-\xff]/g, ''));

describe('settings and small parsers', () => {
  const hostText = fc.oneof(
    anyText(30),
    fc.constantFrom(
      'hooks.example.com',
      '*.example.com',
      'example.com:443',
      'https://a.example',
      ...FOREIGN_HOSTS,
    ),
    fc.domain(),
  );

  it('webhook hosts are exact DNS names', () => {
    fc.assert(
      fc.property(fc.array(hostText, { maxLength: 4 }), (parts) => {
        try {
          for (const host of webhookHostsFrom({ LB_WEBHOOK_HOSTS: parts.join(',') })) {
            expect(new URL(`https://${host}/`).hostname).toBe(host);
            expect(host).toMatch(/^[a-z0-9.-]+$/);
            expect(host).not.toMatch(/^[\d.]+$|\*|localhost$/);
          }
        } catch (error) {
          expect(error).toBeInstanceOf(ConfigError);
        }
      }),
      runs(1500),
    );
  });

  it('an accepted webhook URL is https to a listed host', () => {
    const url = fc
      .tuple(
        fc.constantFrom('https://', 'http://', 'https:/', 'https:\\\\', 'ftp://', ''),
        fc.constantFrom('', 'u@', 'u:p@', 'hooks.example.com@', '%68'),
        fc.oneof(
          fc.constantFrom(
            'hooks.example.com',
            'HOOKS.example.com',
            'hooks.example.com.',
            'hooks.example.com:443',
            'hooks.example.com:8443',
          ),
          hostText,
        ),
        fc.oneof(fc.webPath(), anyText(20)),
      )
      .map((p) => p.join(''));
    fc.assert(
      fc.property(url, (text) => {
        const r = checkWebhookUrl(text, ['hooks.example.com']);
        if (!r.ok) return;
        expect(r.url.origin).toBe('https://hooks.example.com');
        expect(r.url.username + r.url.password).toBe('');
      }),
      runs(2000),
    );
  });

  it('allowed hosts and origins load or fail with a configuration error', () => {
    fc.assert(
      fc.property(fc.array(fc.oneof(hostText, fc.webUrl()), { minLength: 1, maxLength: 3 }), (given) => {
        for (const load of [allowedHostsFrom, allowedOriginsFrom]) {
          try {
            for (const v of load('LB_X', given)) expect(v).not.toMatch(/[\s*@\\]/);
          } catch (error) {
            expect(error).toBeInstanceOf(ConfigError);
          }
        }
      }),
      runs(1000),
    );
  });

  it('a client key is an IPv4 address or a /64, the same for every spelling', () => {
    fc.assert(
      fc.property(fc.oneof(fc.ipV4(), fc.ipV6(), anyText(30)), (text) => {
        const key = clientKey(text);
        if (key === undefined) return;
        expect(key).toMatch(/^(?:\d{1,3}(?:\.\d{1,3}){3}|[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){3}::\/64)$/);
        expect(clientKey(text.toUpperCase())).toBe(key);
        if (!text.includes(':')) expect(clientKey(`::ffff:${text}`)).toBe(key);
      }),
      runs(2000),
    );
  });

  it('an admin cursor decodes to a key of the list or is a 400', () => {
    const cursor = fc.oneof(
      anyText(),
      fc.tuple(fc.constantFrom('a:', 'b:', 'c:', ''), fc.string({ maxLength: 40 })).map(([d, k]) => {
        const latin = (d + k).replace(/[^\0-\xff]/g, '');
        return btoa(latin).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
      }),
    );
    fc.assert(
      fc.property(cursor, fc.constantFrom(undefined, USER_CURSOR_KEY, CLIENT_CURSOR_KEY), (text, pattern) => {
        try {
          const page = pageArgs({ cursor: text }, pattern);
          const key = page.after ?? page.before;
          expect(key).toMatch(/^[\x21-\x7e]{1,512}$/);
          expect(
            pageArgs({ cursor: encodeCursor(page.after === undefined ? 'b' : 'a', key as string) }, pattern),
          ).toEqual(page);
        } catch (error) {
          if (!(error instanceof AdminError)) throw error;
          expect(error.status).toBe(400);
        }
      }),
      runs(1500),
    );
  });

  it('pass-through headers give a valid scope or a message without the value', async () => {
    const H = PASS_THROUGH_HEADERS;
    const good: Record<string, string> = {
      [H.apiKey]: CANARY,
      [H.environmentId]: '01234567-89ab-4cde-8f01-23456789abcd',
    };
    await fc.assert(
      fc.asyncProperty(
        fc.dictionary(fc.constantFrom(...Object.values(H)), headerValue, {
          maxKeys: 3,
          noNullPrototype: true,
        }),
        async (some) => {
          const r = await parsePassThrough(new Headers({ ...good, ...some }));
          if (r.ok) {
            expect(JSON.stringify(r)).not.toContain(CANARY);
            expect(r.scope.environmentId).toMatch(/^[A-Za-z0-9-]+$/);
            return;
          }
          expect(r.message).not.toContain(CANARY);
          for (const v of Object.values(some))
            if (v.trim().length > 12) expect(r.message).not.toContain(v.trim());
        },
      ),
      runs(1000),
    );
  });
});

const text = async (res: Response): Promise<string> => {
  const body = await res.text();
  expect(res.status, body.slice(0, 200)).toBeLessThan(500);
  expect(body).not.toContain('LB_INTERNAL');
  return body;
};

describe('MCP route', () => {
  let h: Harness;
  let token: string;
  beforeAll(async () => {
    h = (await nodeTarget.make()) as Harness;
    token = await h.addUser('ann', 'member');
    await h.addWorkspace('shop', 'ann');
  });
  afterAll(() => h.close());

  const HEADERS = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    'mcp-protocol-version': '2025-06-18',
  };
  const method = fc.oneof(
    fc.constantFrom(
      'initialize',
      'tools/list',
      'tools/call',
      'ping',
      'notifications/initialized',
      'resources/list',
      'resources/read',
      'prompts/get',
      'tasks/get',
      'tasks/cancel',
      'logging/setLevel',
      'completion/complete',
      'server/discover',
    ),
    anyText(12),
  );
  const message = fc.record(
    {
      jsonrpc: fc.oneof({ weight: 5, arbitrary: fc.constant('2.0') }, { weight: 1, arbitrary: anyJson(1) }),
      id: fc.oneof(
        { weight: 5, arbitrary: fc.oneof(fc.integer(), anyText(8)) },
        { weight: 1, arbitrary: anyJson(1) },
      ),
      method,
      params: fc.oneof(
        anyJson(2),
        fc.record({
          name: fc.constantFrom('search_products', 'whoami', 'get_product', '__proto__'),
          arguments: anyJson(2),
        }),
        fc.record({ uri: anyText(), taskId: anyText(), protocolVersion: anyText(12) }),
      ),
    },
    { requiredKeys: ['jsonrpc', 'method'] },
  );

  it('answers any body without a server error', async () => {
    const body = fc.oneof(
      message.map((m) => JSON.stringify(m)),
      fc.array(message, { maxLength: 3 }).map((m) => JSON.stringify(m)),
      anyJson().map((v) => JSON.stringify(v)),
      anyText(),
    );
    await fc.assert(
      fc.asyncProperty(body, async (b) => {
        await text(await h.request('/mcp/shop', { method: 'POST', token, headers: HEADERS, body: b }));
      }),
      runs(250),
    );
  });

  it('answers any method, path and header without a server error, and gives nothing without a token', async () => {
    const path = fc.oneof(
      fc.constantFrom(
        '/mcp/shop',
        '/mcp',
        '/mcp/',
        '/mcp/shop/',
        '/mcp/shop/x',
        '/healthz',
        '/readyz',
        '/admin/v1/users',
        '/.well-known/oauth-protected-resource/mcp/shop',
      ),
      anyText(20).map((t) => `/mcp/${encodeURIComponent(wellFormed(t))}`),
      anyText(20).map((t) => `/${encodeURIComponent(wellFormed(t))}`),
      fc.string({ unit: 'binary-ascii', maxLength: 20 }).map((t) => `/mcp/${t}`),
    );
    const name = fc.constantFrom(
      'content-type',
      'accept',
      'mcp-protocol-version',
      'mcp-session-id',
      'content-length',
      'origin',
      'x-forwarded-for',
      'authorization',
      'cookie',
      'host',
      'last-event-id',
      'mcp-method',
      'mcp-name',
      'sec-fetch-site',
    );
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom('GET', 'POST', 'DELETE', 'PUT', 'OPTIONS', 'HEAD', 'PATCH'),
        path,
        fc.dictionary(name, headerValue, { maxKeys: 4, noNullPrototype: true }),
        async (m, p, some) => {
          const list = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
          const res = await h.request(p, {
            method: m,
            headers: { ...HEADERS, ...some },
            ...(m === 'GET' || m === 'HEAD' ? {} : { body: list }),
          });
          expect(await text(res)).not.toContain('search_products');
        },
      ),
      runs(500),
    );
  });
});

describe('admin API', () => {
  let h: Harness;
  let token: string;
  beforeAll(async () => {
    h = (await nodeTarget.make({ bootstrapSecret: CANARY })) as Harness;
    await h.addUser('olga', 'owner');
    token = await h.addUser('admin', 'owner', 'admin');
    await h.addWorkspace('shop', 'olga');
  });
  afterAll(() => h.close());

  const ops = Object.entries(
    (adminOpenApi() as { paths: Record<string, Record<string, { operationId: string }>> }).paths,
  )
    .flatMap(([path, methods]) =>
      Object.entries(methods).map(([m, def]) => ({ path, method: m.toUpperCase(), id: def.operationId })),
    )
    // Ending every token of the caller would only make the rest of the run a series of 401.
    .filter((o) => !['revokeAllTokens', 'deleteUser', 'updateUser', 'revokeToken'].includes(o.id));

  it('answers any body, id and query of every operation without a server error', async () => {
    const request = fc.constantFrom(...ops).chain((op) => {
      const sample = (SAMPLES[op.id]?.body ?? {}) as Record<string, unknown>;
      const names = [...Object.keys(sample), 'config', 'name', 'confirm'];
      const value = fc.oneof(anyJson(2), anyText());
      return fc.record({
        op: fc.constant(op),
        id: fc.oneof(anyText(16), fc.constantFrom('admin', 'olga', '..', '%00')),
        query: fc.dictionary(
          fc.constantFrom('limit', 'cursor', 'from', 'to', 'user', 'id', 'format', 'action'),
          anyText(16),
          { maxKeys: 3, noNullPrototype: true },
        ),
        body: fc.oneof(
          {
            weight: 5,
            arbitrary: fc
              .dictionary(fc.constantFrom(...names), value, { maxKeys: 3, noNullPrototype: true })
              .map((some) => JSON.stringify({ ...sample, ...some })),
          },
          { weight: 1, arbitrary: anyJson().map((v) => JSON.stringify(v)) },
          { weight: 1, arbitrary: anyText() },
        ),
      });
    });
    await fc.assert(
      fc.asyncProperty(request, async ({ op, id, query, body }) => {
        const path = op.path.replace(/\{\w+\}/g, () => encodeURIComponent(wellFormed(id)) || 'x');
        const search = new URLSearchParams(query).toString();
        const res = await h.request(`/admin/v1${path}${search === '' ? '' : `?${search}`}`, {
          method: op.method,
          token,
          headers: { 'content-type': 'application/json' },
          ...(op.method === 'GET' ? {} : { body }),
        });
        const answer = await text(res);
        if (res.status >= 400) expect(Object.keys(JSON.parse(answer))).toEqual(['error']);
      }),
      runs(500),
    );
    expect(h.logLines.join('\n')).not.toContain('admin request failed');
  });

  it('a secret in any field of a refused body is not repeated', async () => {
    const field = fc.constantFrom('key', 'apiKey', 'privateKey', 'token', 'password', 'name', 'x');
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom('/credentials', '/admin-credentials', '/config/import'),
        field,
        anyText(8),
        async (path, name, extra) => {
          const res = await h.request(`/admin/v1${path}`, {
            method: 'POST',
            token,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ [name]: `${CANARY} ${extra}`, bad: 1 }),
          });
          expect(res.status).toBeGreaterThanOrEqual(400);
          expect(await text(res)).not.toContain(CANARY);
        },
      ),
      runs(150),
    );
    expect(h.logLines.join('\n')).not.toContain(CANARY);
  });

  it('bootstrap answers any body and refuses every wrong secret', async () => {
    const empty = (await nodeTarget.make({ bootstrapSecret: CANARY })) as Harness;
    const header = fc.oneof(fc.constant(`Bearer ${CANARY}`), headerValue);
    const body = fc.oneof(anyJson(), fc.record({ name: anyJson(1), email: anyText(), x: anyText() }));
    try {
      await fc.assert(
        fc.asyncProperty(header, body, async (authorization, value) => {
          const res = await empty.request('/admin/v1/bootstrap', {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization },
            body: JSON.stringify(value),
          });
          expect(await text(res)).not.toContain(CANARY);
          if (authorization.trim() !== `Bearer ${CANARY}`) expect(res.status).toBeGreaterThanOrEqual(400);
        }),
        runs(200),
      );
    } finally {
      await empty.close();
    }
  });
});

describe('sign-in and OAuth routes without a session', () => {
  let w: OAuthWorld;
  beforeAll(async () => {
    w = await oauthWorld(
      { LB_PANEL_TOKEN_SIGNIN: 'on' },
      {
        throttle: memoryFailureThrottle(new FailureThrottle({ limit: 1_000_000 })),
        // Every class unlimited: what a limiter answers is not under test here.
        rateLimiter: { take: () => ({ ok: true }), takeAll: () => ({ ok: true }) },
      },
    );
  });
  afterAll(() => w.h.close());

  it('answer any parameters without a server error, a foreign redirect or a token', async () => {
    const names = [
      'response_type',
      'client_id',
      'redirect_uri',
      'code_challenge',
      'code_challenge_method',
      'state',
      'resource',
      'scope',
      'grant_type',
      'code',
      'code_verifier',
      'refresh_token',
      'token',
      'next',
      'error',
      'decision',
      'redirect_uris',
    ];
    const value = fc.oneof(
      anyText(),
      fc.constantFrom(
        'code',
        'S256',
        'authorization_code',
        'refresh_token',
        'mcp',
        `${ORIGIN}/mcp/shop`,
        'https://client.example.test/oauth/client.json',
        'https://evil.example/cb',
        '//evil.example',
        'http://127.0.0.1:1/callback',
      ),
    );
    const params = fc.array(fc.tuple(fc.constantFrom(...names), value), { maxLength: 8 });
    const route = fc.constantFrom(
      ['GET', '/oauth/authorize'],
      ['POST', '/oauth/authorize'],
      ['POST', '/oauth/token'],
      ['POST', '/oauth/revoke'],
      ['POST', '/oauth/register'],
      ['GET', '/auth/login'],
      ['GET', '/auth/login/github'],
      ['GET', '/auth/callback/github'],
      ['GET', '/auth/setup'],
      ['POST', '/auth/setup'],
      ['POST', '/auth/token'],
      ['GET', '/auth/reauth'],
      ['POST', '/auth/reauth'],
      ['POST', '/auth/logout'],
      ['GET', '/admin'],
    );
    await fc.assert(
      fc.asyncProperty(route, params, fc.boolean(), async ([method, path], pairs, json) => {
        const form = new URLSearchParams(pairs.map(([k, v]) => [k, wellFormed(v)])).toString();
        const res = await w.h.request(method === 'GET' ? `${path}?${form}` : (path as string), {
          method: method as string,
          headers: {
            origin: ORIGIN,
            'sec-fetch-site': 'same-origin',
            'content-type': json ? 'application/json' : 'application/x-www-form-urlencoded',
          },
          ...(method === 'GET' ? {} : { body: json ? JSON.stringify(Object.fromEntries(pairs)) : form }),
        });
        const body = await text(res);
        expect(body).not.toMatch(/lb[tar]_[a-z2-7]{8}_/);
        const location = res.headers.get('location');
        if (location !== null) {
          const to = new URL(location, ORIGIN);
          expect([HOST, 'github.com', '127.0.0.1:1', '127.0.0.1']).toContain(to.host);
        }
      }),
      runs(400),
    );
  });
});
