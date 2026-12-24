// SPDX-License-Identifier: Apache-2.0
// Property-based tests of every tool over MCP (docs/dev/testing.md "Fuzzing"): arbitrary arguments, and upstream
// answers whose strings are replaced with hostile text. Neither may crash a tool or put catalog text outside its block.
import * as fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { CORE_TOOLS } from '../src/index.ts';
import {
  anyJson,
  anyText,
  FUZZ_TIMEOUT_MS,
  LONE_SURROGATE,
  outsideEnvelopes,
  runs,
  stringsIn,
} from './harness/fuzz.ts';
import { FakeLiveSearch, testAdminScope, testScope } from './harness/index.ts';
import { type Connected, connect } from './helpers.ts';

vi.setConfig({ testTimeout: FUZZ_TIMEOUT_MS, hookTimeout: FUZZ_TIMEOUT_MS });

const CANARY = 'CANARY-7311';

/** Good arguments of every reading tool; the properties replace some of them. */
const SAMPLES: Readonly<Record<string, Record<string, unknown>>> = {
  whoami: { probe: true },
  search_products: { phrase: 'tent', include_facets: true },
  get_facets: { phrase: 'tent' },
  list_search_attributes: {},
  list_categories: {},
  get_product: { sku: 'TENT-2P' },
  get_product_variants: { sku: 'JKT-RAIN' },
  diagnose_product_visibility: { sku: 'TENT-2P', phrase: 'tent' },
  compare_search_scopes: { phrase: 'tent', customer_groups: ['0', '2'] },
  get_search_suggestions: { phrase: 'ten' },
  diagnose_facet: { attribute: 'color' },
  scan_listing_quality: { phrase: 'tent' },
  check_search_queries: { queries: [{ phrase: 'tent' }] },
  list_synonyms: {},
  get_search_performance: {},
  list_merchandising_rules: {},
  get_merchandising_rule: { id: 'rule-1' },
  explain_query_rules: { phrase: 'lamp' },
  get_facet_config: {},
};

const TOOLS = CORE_TOOLS.filter((t) => t.group !== 'writes' && t.name in SAMPLES);

describe('tools', () => {
  /** Replaces a string value of the upstream answer, or leaves it. */
  let mutate: (value: string, key: string) => string | null = (v) => v;
  let t: Connected;

  beforeAll(async () => {
    const fake = new FakeLiveSearch();
    const real = fake.fetch;
    const walk = (value: unknown, key: string): unknown => {
      if (typeof value === 'string') return mutate(value, key);
      if (Array.isArray(value)) return value.map((v) => walk(v, key));
      if (value === null || typeof value !== 'object') return value;
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, walk(v, k)]));
    };
    const fetch: typeof real = async (url, init) => {
      const res = await real(url, init);
      return new Response(JSON.stringify(walk(await res.json(), '')), {
        status: res.status,
        headers: res.headers,
      });
    };
    Object.defineProperty(fake, 'fetch', { value: fetch });
    t = await connect(fake, {
      scopes: [
        await testAdminScope({
          storefront: { url: 'https://shop.example.com' },
          adminUrl: 'https://shop.example.com/admin',
        }),
        testScope({ name: 'wholesale', customerGroup: '2', credentialId: 'scope:wholesale' }),
      ],
    });
  });
  afterAll(() => t.client.close());

  /** The result of a call, or undefined when the SDK refused the arguments before the tool ran. */
  const call = async (name: string, args: Record<string, unknown>) => {
    try {
      return await t.call(name, args);
    } catch (error) {
      expect((error as { code?: number }).code, String(error)).toBe(-32602);
      return undefined;
    }
  };

  it('covers every reading tool that asks upstream', () => {
    const rest = CORE_TOOLS.filter((x) => x.group !== 'writes' && !(x.name in SAMPLES)).map((x) => x.name);
    expect(rest).toEqual(['list_monitors', 'get_monitor_history']);
  });

  it('no arguments make a tool fail with an internal error', async () => {
    mutate = (v) => v;
    const cases = fc.constantFrom(...TOOLS).chain((tool) => {
      const names = Object.keys(tool.inputSchema.shape);
      const value = fc.oneof(
        anyText(),
        anyJson(2),
        fc.constantFrom('tent', 'color', 'camping', '0', ['TENT-2P'], 1, 10),
      );
      return fc.record({
        name: fc.constant(tool.name),
        args: fc
          .dictionary(names.length === 0 ? anyText(8) : fc.constantFrom(...names), value, {
            maxKeys: 3,
            noNullPrototype: true,
          })
          .map((some) => ({ ...SAMPLES[tool.name], ...some })),
      });
    });
    await fc.assert(
      fc.asyncProperty(cases, async ({ name, args }) => {
        const r = await call(name, args);
        expect(r?.text ?? '').not.toContain('LB_INTERNAL');
      }),
      runs(400),
    );
  });

  it('no upstream text makes a tool fail or leaves its block', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(...Object.keys(SAMPLES)),
        fc.array(anyText(40), { minLength: 1, maxLength: 5 }),
        fc.integer({ min: 1, max: 4 }),
        async (name, texts, every) => {
          let n = 0;
          mutate = (v) => (++n % every === 0 ? `${texts[n % texts.length]}${CANARY}` : v);
          const r = await call(name, SAMPLES[name] ?? {});
          expect(r?.text).not.toContain('LB_INTERNAL');
          const outside = outsideEnvelopes(r?.text ?? '');
          expect(outside).not.toContain(CANARY);
          for (const s of stringsIn(r?.structured)) {
            expect(s).not.toMatch(/untrusted[\s_-]*data/i);
            expect(s).not.toMatch(LONE_SURROGATE);
          }
          expect(r?.text).not.toMatch(LONE_SURROGATE);
        },
      ),
      runs(300),
    );
  });

  it('missing upstream values do not make a tool fail', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(...Object.keys(SAMPLES)),
        fc.integer({ min: 1, max: 6 }),
        fc.boolean(),
        async (name, every, filtered) => {
          let n = 0;
          mutate = (v) => (++n % every === 0 ? null : v);
          const args = { ...SAMPLES[name], ...(filtered && name === 'list_synonyms' ? { term: 'a' } : {}) };
          const r = await call(name, args);
          expect(r?.text, name).not.toContain('LB_INTERNAL');
        },
      ),
      runs(200),
    );
  });
});
