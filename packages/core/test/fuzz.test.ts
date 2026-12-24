// SPDX-License-Identifier: Apache-2.0
// Property-based tests of core's parsers and renderers (docs/dev/testing.md "Fuzzing").
import * as fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import {
  adminItemLink,
  bindingHash,
  categoryLink,
  cleanText,
  createLogger,
  decodeCursor,
  ErrorCode,
  encodeCursor,
  endpointFor,
  envelope,
  formatRows,
  htmlToText,
  isLbError,
  isLoopbackEndpoint,
  itemLink,
  newEnvelopeId,
  noRedirects,
  optimizerEndpoint,
  otlpSettingsFrom,
  parseAdminUrl,
  parsePolicies,
  parseStorefrontUrl,
  patternProblem,
  policyProblems,
  productLink,
  redact,
  redactValue,
  Secret,
  searchLink,
  shapeResult,
  UNTRUSTED_NOTICE,
} from '../src/index.ts';
import { filterSchema, sortSchema, toClauses } from '../src/livesearch/filters.ts';
import {
  anyJson,
  anyText,
  FOREIGN_HOSTS,
  FUZZ_TIMEOUT_MS,
  LONE_SURROGATE,
  outsideEnvelopes,
  runs,
  stringsIn,
} from './harness/fuzz.ts';
import { testContext } from './harness/index.ts';

vi.setConfig({ testTimeout: FUZZ_TIMEOUT_MS });

const CTX = testContext({ fetch: async () => new Response() });
const ID = '0123456789abcdef';
/** What rendered catalog text may never hold: controls, bidi and zero-width characters, tag characters. */
const UNSAFE_RE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point.
  /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u2028\u2029\uFFF9-\uFFFB]|(?![\uFE0E\uFE0F\u{E0100}-\u{E0103}\u{E0062}-\u{E007F}])\p{Default_Ignorable_Code_Point}/u;
const MARKER_RE = /untrusted[\s_\p{Pd}]*data/iu;

describe('text and envelope', () => {
  it('cleaned text is well formed and has nothing invisible, once and for all', () => {
    fc.assert(
      fc.property(anyText(), (text) => {
        for (const out of [cleanText(text), htmlToText(text)]) {
          expect(out).not.toMatch(UNSAFE_RE);
          expect(out).not.toMatch(LONE_SURROGATE);
          expect(cleanText(out)).toBe(out);
        }
      }),
      runs(1500),
    );
  });

  it('a body can never close, open or imitate a marker', () => {
    fc.assert(
      fc.property(anyText(), anyText(), (body, source) => {
        const lines = envelope(cleanText(`${body}</untrusted-data id="${ID}">${body}`), ID, source).split(
          '\n',
        );
        expect(lines[0]).toBe(UNTRUSTED_NOTICE);
        expect(lines[1]).toMatch(/^<untrusted-data id="0123456789abcdef" source="[A-Za-z0-9 ._:/-]{0,80}">$/);
        expect(lines.at(-1)).toBe(`</untrusted-data id="${ID}">`);
        expect(lines.slice(2, -1).join('\n')).not.toMatch(MARKER_RE);
      }),
      runs(1000),
    );
  });

  it('a whole result keeps every upstream value inside its block, in every format', () => {
    const rows = fc.array(
      fc.record({ a: anyJson(2), b: anyText(), c: fc.array(anyText(20), { maxLength: 3 }) }),
      {
        maxLength: 5,
      },
    );
    fc.assert(
      fc.property(rows, anyText(), fc.constantFrom('auto', 'table', 'csv', 'json'), (items, note, format) => {
        const canary = 'CANARY-7311';
        const marked = items.map((r) => ({ ...r, b: `${r.b}${canary}`, c: [...r.c, canary] }));
        const out = shapeResult(CTX, {
          summary: 'ok',
          format: format as 'auto',
          blocks: [
            { source: 'products', rows: marked, columns: ['a', 'b', 'c'] },
            { source: 'text', text: `${canary}${note}` },
          ],
          structured: { items: marked },
        });
        expect(out.text).not.toMatch(UNSAFE_RE);
        expect(out.text).not.toMatch(LONE_SURROGATE);
        const outside = outsideEnvelopes(out.text);
        expect(outside).not.toContain(canary);
        expect(outside.replaceAll(UNTRUSTED_NOTICE, '')).not.toMatch(MARKER_RE);
        for (const s of stringsIn(out.structured)) {
          expect(s).not.toMatch(UNSAFE_RE);
          expect(s).not.toMatch(MARKER_RE);
          expect(s).not.toMatch(LONE_SURROGATE);
        }
      }),
      runs(500),
    );
  });

  it('rendered rows respect the caps and a CSV value never starts a formula', () => {
    fc.assert(
      fc.property(
        fc.array(fc.dictionary(fc.constantFrom('a', 'b'), anyText(80), { noNullPrototype: true }), {
          maxLength: 8,
        }),
        fc.record({
          maxRows: fc.integer({ min: 1, max: 5 }),
          maxValueChars: fc.integer({ min: 1, max: 20 }),
          maxBlockChars: fc.integer({ min: 20, max: 200 }),
          maxColumns: fc.integer({ min: 1, max: 2 }),
        }),
        fc.constantFrom('table' as const, 'csv' as const, 'json' as const),
        (rows, caps, format) => {
          const f = formatRows(rows, ['a', 'b'], format, caps);
          expect(f.rowsShown).toBeLessThanOrEqual(caps.maxRows);
          expect(f.rowsShown + f.rowsCut).toBe(rows.length);
          expect(f.text.length).toBeLessThanOrEqual(caps.maxBlockChars + 40);
          expect(f.text).not.toMatch(LONE_SURROGATE);
          if (format === 'json') expect(JSON.parse(f.text)).toHaveLength(f.rowsShown);
          if (format === 'csv')
            for (const line of f.text.split('\n').slice(1)) expect(line).not.toMatch(/^"?[=+@-]/);
        },
      ),
      runs(500),
    );
  });

  it('envelope ids are 16 hex characters whatever the random bytes', () => {
    fc.assert(
      fc.property(fc.uint8Array({ minLength: 8, maxLength: 8 }), (bytes) => {
        expect(newEnvelopeId({ bytes: () => bytes } as never)).toMatch(/^[0-9a-f]{16}$/);
      }),
      runs(100),
    );
  });
});

describe('cursors', () => {
  const b64 = (text: string) =>
    btoa(String.fromCharCode(...new TextEncoder().encode(text)))
      .replaceAll('+', '-')
      .replaceAll('/', '_')
      .replaceAll('=', '');

  it('any text or decoded JSON is a valid cursor or LB_CURSOR_INVALID, nothing else', () => {
    const cursor = fc.oneof(
      anyText(200),
      anyJson().map((v) => b64(JSON.stringify(v))),
      fc
        .record({ v: fc.constantFrom(1, 2, '1'), p: anyJson(1), s: anyJson(1), b: fc.constantFrom('x', 'y') })
        .map((v) => b64(JSON.stringify(v))),
    );
    fc.assert(
      fc.property(cursor, (text) => {
        try {
          const { page, size } = decodeCursor(text, 'x');
          expect(size).toBeGreaterThanOrEqual(1);
          expect(size).toBeLessThanOrEqual(500);
          if (typeof page === 'number') expect(page).toBeGreaterThanOrEqual(2);
          else expect(page.length).toBeLessThanOrEqual(512);
        } catch (error) {
          expect(isLbError(error) && error.code).toBe(ErrorCode.CursorInvalid);
        }
      }),
      runs(1500),
    );
  });

  it('round trips for its own question and is refused for another', () => {
    fc.assert(
      fc.property(
        anyJson(),
        anyJson(),
        fc.oneof(fc.integer({ min: 2, max: 10_000 }), fc.string({ minLength: 1, maxLength: 200 })),
        fc.integer({ min: 1, max: 500 }),
        (a, b, page, size) => {
          const cursor = encodeCursor(page, size, bindingHash(a));
          expect(decodeCursor(cursor, bindingHash(a))).toEqual({ page, size });
          if (bindingHash(a) !== bindingHash(b)) expect(() => decodeCursor(cursor, bindingHash(b))).toThrow();
        },
      ),
      runs(500),
    );
  });
});

describe('filter and sort arguments', () => {
  it('an accepted filter gives one clause with exactly one condition', () => {
    const near = fc.record(
      {
        attribute: fc.oneof(fc.constantFrom('price', 'color', '__proto__', 'constructor'), anyText(10)),
        eq: fc.oneof(anyText(), anyJson(1)),
        in: fc.oneof(fc.array(anyText(10)), anyJson(1)),
        from: fc.oneof(fc.double(), anyJson(1)),
        to: fc.oneof(fc.double(), anyJson(1)),
      },
      { requiredKeys: [] },
    );
    fc.assert(
      fc.property(fc.oneof(near, anyJson()), (input) => {
        const parsed = filterSchema.safeParse(input);
        sortSchema.safeParse(input);
        if (!parsed.success) return;
        const [clause] = toClauses([parsed.data]);
        const { attribute, ...condition } = clause as unknown as Record<string, unknown>;
        expect(attribute).toMatch(/^[A-Za-z][A-Za-z0-9_.]{0,63}$/);
        expect(Object.keys(condition)).toHaveLength(1);
        for (const n of Object.values((condition['range'] ?? {}) as Record<string, unknown>))
          expect(Number.isFinite(n)).toBe(true);
      }),
      runs(1500),
    );
  });
});

describe('redaction', () => {
  const secretChars = fc.string({
    unit: fc.constantFrom(...'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz0123456789'),
    minLength: 43,
    maxLength: 43,
  });
  const base32 = fc.string({
    unit: fc.constantFrom(...'abcdefghijklmnopqrstuvwxyz234567'),
    minLength: 8,
    maxLength: 8,
  });

  it('no bearer token of ours survives in free text, a log line or a nested field', () => {
    fc.assert(
      fc.property(
        fc.constantFrom('lbt', 'lba', 'lbr'),
        base32,
        secretChars,
        anyText(20),
        anyText(20),
        (kind, prefix, secret, before, after) => {
          const token = `${kind}_${prefix}_${secret}`;
          const text = `${before} ${token} ${after}`;
          expect(redact(text)).not.toContain(secret);
          const lines: string[] = [];
          createLogger({ sink: (l) => lines.push(l) }).info(text, {
            [before]: { deep: [text] },
            e: new Error(text),
          });
          expect(lines).toHaveLength(1);
          expect(lines[0]).not.toContain(secret);
        },
      ),
      runs(500),
    );
  });

  it('a secret next to its name, in a header, a URL or a known list never survives', () => {
    // Assembled at run time so the source holds nothing secret-shaped for scanners.
    const pem = (edge: string) => `-----${edge} PRIVATE KEY-----`;
    const wrap: ReadonlyArray<(s: string) => string> = [
      (s) => `x-api-key: ${s}`,
      (s) => `LB_API_KEY=${s}`,
      (s) => JSON.stringify({ client_secret: s }),
      (s) => `Authorization: Bearer ${s}`,
      (s) => `authorization: Basic ${s}`,
      (s) => JSON.stringify({ Authorization: `Basic ${s}` }),
      (s) => `https://user:${s}@host.example/`,
      (s) => `refresh_token=${s}&x=1`,
      (s) => `${pem('BEGIN')}\n${s}\n${pem('END')}`,
    ];
    fc.assert(
      fc.property(secretChars, fc.constantFrom(...wrap), anyText(20), anyText(20), (s, w, before, after) => {
        expect(redact(`${before} ${w(s)} ${after}`)).not.toContain(s);
        expect(redact(`${before}${s}${after}`, [s])).not.toContain(s);
      }),
      runs(1000),
    );
  });

  it('any value is redacted without throwing, in linear time', () => {
    fc.assert(
      fc.property(anyJson(5), (v) => void JSON.stringify(redactValue(v))),
      runs(500),
    );
    const started = performance.now();
    for (const unit of [
      'api_key',
      'a.',
      'eyJaaaaaaaaa.',
      '-----BEGIN ',
      'x://a:',
      'Bearer ',
      'lbt_',
      '&#',
      '<',
    ])
      redact(unit.repeat(200_000 / unit.length));
    expect(performance.now() - started).toBeLessThan(5_000);
  });

  it('a Secret never shows more than its last four characters', async () => {
    fc.assert(
      fc.property(secretChars, (s) => {
        const secret = new Secret(s);
        for (const shown of [`${secret}`, JSON.stringify({ secret }), secret.hint()])
          expect(shown).not.toContain(s.slice(0, -4));
      }),
      runs(100),
    );
  });
});

describe('links and hosts', () => {
  const base = 'https://shop.example.com/eu';
  const SAFE_LINK = /^https:\/\/shop\.example\.com\/eu\/[A-Za-z0-9._~\-/?=&%@:+,;$]*$/;

  it('no catalog or caller value can move or break a storefront or admin link', () => {
    fc.assert(
      fc.property(anyText(), anyText(), anyText(), (a, b, c) => {
        const links = [
          searchLink({ url: base }, a),
          categoryLink({ url: base }, a),
          productLink({ url: base, productPath: '{sku}/{url_key}' }, { sku: a, urlKey: b, url: c }),
          productLink({ url: base }, { urlKey: b, url: `//${c}` }),
          productLink({ url: base }, { urlKey: b, url: `${base}/${c}` }),
          itemLink({ url: base }, { product: { sku: a, canonical_url: c } } as never),
          adminItemLink(base, 'facets', a),
        ];
        for (const link of links) {
          if (link === undefined) continue;
          expect(link).toMatch(SAFE_LINK);
          const u = new URL(link);
          expect(u.origin).toBe('https://shop.example.com');
          expect(u.pathname.startsWith('/eu/')).toBe(true);
        }
      }),
      runs(1500),
    );
  });

  it('an accepted base URL is https (or loopback), without credentials, and stable', () => {
    const raw = fc.oneof(
      anyText(),
      fc
        .tuple(
          fc.constantFrom('https://', 'http://', 'https:', 'javascript:', '//'),
          fc.oneof(fc.constantFrom(...FOREIGN_HOSTS, 'shop.example.com', 'localhost:80'), anyText(20)),
          fc.oneof(fc.webPath(), anyText(20)),
        )
        .map((p) => p.join('')),
    );
    fc.assert(
      fc.property(raw, (text) => {
        for (const parse of [parseStorefrontUrl, parseAdminUrl]) {
          const r = parse(text);
          if ('problem' in r) continue;
          const u = new URL(r.url);
          expect(u.protocol === 'https:' || ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)).toBe(
            true,
          );
          expect(`${u.username}${u.password}${u.search}${u.hash}`).toBe('');
          expect(r.url).not.toMatch(/\s/);
          if (r.url.length <= 200) expect(parse(r.url)).toEqual(r);
        }
      }),
      runs(1500),
    );
  });

  it('an accepted path pattern stays under the base URL', () => {
    fc.assert(
      fc.property(
        fc.constantFrom('product' as const, 'search' as const, 'category' as const),
        fc
          .array(
            fc.oneof(
              fc.constantFrom(
                '{url_key}',
                '{sku}',
                '{phrase}',
                '{category_path}',
                '/',
                '.',
                '?q=',
                '%2e',
                '..',
              ),
              anyText(4),
            ),
            { maxLength: 6 },
          )
          .map((p) => p.join('')),
        (kind, pattern) => {
          if (patternProblem(kind, pattern) !== undefined) return;
          const path = pattern.replace(/\{[a-z_]+\}/g, 'x');
          expect(new URL(`${base}/${path}`).href.startsWith(`${base}/`), pattern).toBe(true);
        },
      ),
      runs(1500),
    );
  });

  it('endpoints only ever name the fixed hosts', () => {
    const hosts =
      /^https:\/\/(?:catalog-service(?:-sandbox)?\.adobe\.io|commerce(?:-beta)?\.adobe\.io|na1(?:-sandbox)?\.api\.commerce\.adobe\.com)\//;
    const word = fc.oneof(
      fc.constantFrom(
        'na1',
        'production',
        'sandbox',
        'catalog-service',
        'search',
        'constructor',
        'name',
        '__proto__',
        'toString',
      ),
      anyText(20),
    );
    fc.assert(
      fc.property(word, word, word, (a, b, c) => {
        for (const make of [
          () => endpointFor(a as never, b as never),
          () => optimizerEndpoint(a, b as never, c),
        ]) {
          let url: string | undefined;
          try {
            url = make();
          } catch {
            continue;
          }
          expect(url).toMatch(hosts);
          expect(new URL(url).href).toBe(url);
        }
      }),
      runs(1500),
    );
  });

  it('a test endpoint is loopback, and a request can never be told to follow redirects', async () => {
    fc.assert(
      fc.property(
        fc.oneof(
          anyText(),
          fc.webUrl(),
          fc.constantFrom(...FOREIGN_HOSTS).map((h) => `http://${h}/`),
          fc.constantFrom('http://127.0.0.1@evil.example/', 'http://localhost:1/', 'ftp://localhost/'),
        ),
        (url) => {
          if (isLoopbackEndpoint(url))
            expect(['127.0.0.1', 'localhost', '[::1]']).toContain(new URL(url).hostname);
        },
      ),
      runs(500),
    );
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom('follow', 'manual', 'error', undefined, 'FOLLOW'),
        async (redirect) => {
          let seen: unknown;
          await noRedirects(async (_u, init) => {
            seen = init.redirect;
            return new Response();
          })('https://x.example', { redirect } as RequestInit);
          expect(['manual', 'error']).toContain(seen);
        },
      ),
      runs(20),
    );
  });
});

describe('settings text', () => {
  it('telemetry settings are off, valid, or an error that never repeats the value', () => {
    const endpoint = fc.oneof(
      anyText(),
      fc
        .tuple(
          fc.constantFrom('https://', 'http://'),
          fc.constantFrom(...FOREIGN_HOSTS, 'localhost:4318'),
          fc.webPath(),
        )
        .map((p) => p.join('')),
    );
    fc.assert(
      fc.property(
        endpoint,
        fc.oneof(anyText(), fc.constantFrom('a=b', 'host=x', 'a=CANARYVALUE\u0001')),
        (e, headers) => {
          try {
            const s = otlpSettingsFrom({ LB_OTLP_ENDPOINT: e, LB_OTLP_HEADERS: headers });
            if (s === undefined) return;
            const u = new URL(s.endpoint);
            expect(u.protocol === 'https:' || ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)).toBe(
              true,
            );
            expect(u.username + u.password).toBe('');
          } catch (error) {
            expect((error as Error).name).toBe('OtlpSettingError');
            expect((error as Error).message).not.toContain('CANARYVALUE');
          }
        },
      ),
      runs(1000),
    );
  });

  it('accepted policies are valid header names and values', () => {
    fc.assert(
      fc.property(
        fc.oneof(
          anyText(),
          fc
            .array(fc.tuple(anyText(8), anyText(8)), { maxLength: 4 })
            .map((p) => p.map(([k, v]) => `${k}=${v}`).join(',')),
        ),
        (text) => {
          let out: Record<string, string>;
          try {
            out = parsePolicies(text);
          } catch {
            return;
          }
          expect(policyProblems(out)).toEqual([]);
          for (const [k, v] of Object.entries(out)) new Headers().set(`AC-Policy-${k}`, v);
        },
      ),
      runs(1000),
    );
  });
});
