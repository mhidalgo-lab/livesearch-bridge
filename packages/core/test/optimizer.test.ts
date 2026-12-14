// SPDX-License-Identifier: Apache-2.0
// Commerce Optimizer scopes (ADR-0013): hosts, headers, validation, cache isolation and what each tool does.
import { describe, expect, it } from 'vitest';
import {
  allEndpoints,
  describeScope,
  documents,
  endpointFor,
  optimizerEndpoint,
  queryLiveSearch,
  ResponseCache,
  scopeFingerprint,
  scopeHeaders,
  scopeProblems,
  systemClock,
  withCustomerGroup,
} from '../src/index.ts';
import {
  FAKE_TENANT_ID,
  FAKE_VIEW_ID,
  FAKE_VIEW_LIGHTING_ID,
  FakeLiveSearch,
  testContext,
  testOptimizerScope,
  testScope,
} from './harness/index.ts';
import { connect } from './helpers.ts';

const scopes = () => [
  testOptimizerScope(),
  testOptimizerScope({ name: 'lighting', viewId: FAKE_VIEW_LIGHTING_ID, credentialId: 'scope:lighting' }),
  testOptimizerScope({
    name: 'wholesale-view',
    priceBookId: 'wholesale',
    credentialId: 'scope:wholesale-view',
  }),
  testScope({ name: 'catalog' }),
];

describe('optimizer endpoints', () => {
  it('builds the host from the closed region list, the environment and a validated tenant id', () => {
    expect(optimizerEndpoint('na1', 'sandbox', 'abc-123')).toBe(
      'https://na1-sandbox.api.commerce.adobe.com/abc-123/graphql',
    );
    expect(optimizerEndpoint('na1', 'production', 'abc-123')).toBe(
      'https://na1.api.commerce.adobe.com/abc-123/graphql',
    );
  });

  it('refuses a region, environment or tenant id that could change the host or the path', () => {
    expect(() => optimizerEndpoint('evil.example', 'production', 'abc')).toThrow(/No Commerce Optimizer/);
    expect(() => optimizerEndpoint('na1', 'staging' as never, 'abc')).toThrow();
    for (const tenant of [
      'a/b',
      'a..b',
      '../x',
      'a.b',
      'a b',
      '-a',
      'a-',
      '',
      'a?x=1',
      'a#b',
      'a@b',
      'a'.repeat(65),
    ])
      expect(() => optimizerEndpoint('na1', 'production', tenant), tenant).toThrow();
  });

  it('keeps the fixed list of the other two kinds and does not list the optimizer in it', () => {
    expect(allEndpoints().every((u) => !new URL(u).hostname.endsWith('.api.commerce.adobe.com'))).toBe(true);
    expect(() => endpointFor('optimizer', 'production')).toThrow(/No Live Search endpoint/);
  });
});

describe('optimizer scope', () => {
  it('validates its fields in our words', () => {
    expect(scopeProblems(testOptimizerScope())).toEqual([]);
    expect(scopeProblems(testOptimizerScope({ region: 'zz9' })).join()).toMatch(/region must be one of na1/);
    expect(scopeProblems(testOptimizerScope({ tenantId: 'a/b' })).join()).toMatch(/tenant id/);
    expect(scopeProblems(testOptimizerScope({ viewId: 'bad id!' })).join()).toMatch(/catalog view id/);
    expect(scopeProblems(testOptimizerScope({ priceBookId: 'x\ny' })).join()).toMatch(/price book id/);
    expect(scopeProblems(testOptimizerScope({ policies: { 'Bad Name': 'x' } })).join()).toMatch(
      /policy name/,
    );
    expect(scopeProblems(testOptimizerScope({ policies: { 'x\r\nHost: evil': 'x' } })).join()).toMatch(
      /policy name/,
    );
    expect(scopeProblems(testOptimizerScope({ policies: { Brand: 'a\r\nHost: evil' } })).join()).toMatch(
      /policy value/,
    );
    expect(scopeProblems(testOptimizerScope({ policies: { Brand: 'Ünï' } })).join()).toMatch(/policy value/);
    expect(scopeProblems(testOptimizerScope({ policies: { Brand: 'A', brand: 'B' } })).join()).toMatch(
      /named twice/,
    );
  });

  it('sends the view, price book and policy headers, and no key or Magento headers', async () => {
    const headers = await scopeHeaders(
      testOptimizerScope({ priceBookId: 'wholesale', policies: { Brand: 'Acme' } }),
      'req-1',
    );
    expect(Object.keys(headers).sort()).toEqual(
      [
        'AC-Policy-Brand',
        'AC-Price-Book-ID',
        'AC-View-ID',
        'Accept',
        'Content-Type',
        'User-Agent',
        'X-Request-Id',
      ].sort(),
    );
    expect(headers['AC-View-ID']).toBe(FAKE_VIEW_ID);
    const plain = await scopeHeaders(testOptimizerScope(), 'req-1');
    expect(Object.keys(plain)).not.toContain('AC-Price-Book-ID');
  });

  it('shows the Optimizer fields and never a key', () => {
    const d = describeScope(testOptimizerScope({ policies: { Brand: 'Acme' } }));
    expect(d).toMatchObject({
      api: 'optimizer',
      region: 'na1',
      tenantId: FAKE_TENANT_ID,
      viewId: FAKE_VIEW_ID,
    });
    expect(d['policies']).toBe('Brand');
    expect(d['apiKey']).toBe('not used');
  });

  it('refuses a customer group', () => {
    expect(() => withCustomerGroup(testOptimizerScope(), '2')).toThrow(/not available for this API kind/);
    expect(withCustomerGroup(testOptimizerScope(), undefined).api).toBe('optimizer');
  });

  it('fingerprints every field, so two views never share a cache entry', () => {
    const base = scopeFingerprint(testOptimizerScope());
    const variants = [
      testOptimizerScope({ viewId: FAKE_VIEW_LIGHTING_ID }),
      testOptimizerScope({ priceBookId: 'wholesale' }),
      testOptimizerScope({ policies: { Brand: 'Acme' } }),
      testOptimizerScope({ policies: { Brand: 'Other' } }),
      testOptimizerScope({ tenantId: 'other-tenant' }),
      testOptimizerScope({ environment: 'sandbox' }),
    ].map(scopeFingerprint);
    expect(new Set([base, ...variants]).size).toBe(variants.length + 1);
  });

  it('keeps cache entries apart even when the credential id is the same', async () => {
    const fake = new FakeLiveSearch();
    const cache = new ResponseCache({ maxEntries: 100, maxBytes: 64 * 1024 * 1024, clock: systemClock });
    const run = async (viewId: string) => {
      const ctx = testContext({ fetch: fake.fetch, responseCache: cache });
      const scope = testOptimizerScope({ viewId, credentialId: 'scope:shared' });
      return queryLiveSearch(ctx, scope, documents.PRODUCT_SEARCH_OPTIMIZER, { phrase: '', page_size: 5 });
    };
    const all = await run(FAKE_VIEW_ID);
    const lighting = await run(FAKE_VIEW_LIGHTING_ID);
    expect(fake.requests).toHaveLength(2);
    expect(lighting.cachedAgeMs).toBeUndefined();
    expect(lighting.data.productSearch?.total_count).toBeLessThan(all.data.productSearch?.total_count ?? 0);
    await run(FAKE_VIEW_ID);
    expect(fake.requests).toHaveLength(2);
  });
});

describe('tools on an optimizer scope', () => {
  const connected = () => connect(new FakeLiveSearch(), { scopes: scopes() });

  it('search_products reads the view: right host, right headers, no customer group, no key', async () => {
    const t = await connected();
    const r = await t.call('search_products', { phrase: 'lamp' });
    expect(r.isError).toBe(false);
    const req = t.fake.requests[0];
    expect(req?.url).toBe(`https://na1.api.commerce.adobe.com/${FAKE_TENANT_ID}/graphql`);
    expect(req?.operationName).toBe('LbProductSearchOptimizer');
    expect(req?.headers['ac-view-id']).toBe(FAKE_VIEW_ID);
    expect(req?.headers['x-api-key']).toBeUndefined();
    expect(Object.keys(req?.headers ?? {}).some((k) => k.startsWith('magento-'))).toBe(false);
    expect(req?.variables).not.toHaveProperty('context');
    expect(r.text).toContain('GLOW-OK');
    expect(r.structured?.['scope']).toMatchObject({ api: 'optimizer', viewId: FAKE_VIEW_ID });
  });

  it('shows different products for two views and prices for a price book', async () => {
    const t = await connected();
    const all = await t.call('search_products', { limit: 100 });
    const light = await t.call('search_products', { scope: 'lighting', limit: 100 });
    expect(light.structured?.['totalCount']).toBeLessThan(all.structured?.['totalCount'] as number);
    expect(light.text).toContain('GLOW-OK');
    expect(light.text).not.toContain('TENT-2P');
    const guest = await t.call('get_product', { sku: 'TENT-2P' });
    const wholesale = await t.call('get_product', { sku: 'TENT-2P', scope: 'wholesale-view' });
    expect(guest.text).toContain('TENT-2P');
    expect(wholesale.text).not.toEqual(guest.text);
  });

  it('get_facets, list_search_attributes, get_product and get_product_variants work', async () => {
    const t = await connected();
    expect((await t.call('get_facets', {})).isError).toBe(false);
    expect((await t.call('list_search_attributes', {})).isError).toBe(false);
    const product = await t.call('get_product', { sku: 'JKT-RAIN' });
    expect(product.isError).toBe(false);
    expect(product.text).toContain('opt-size-m');
    expect((await t.call('get_product_variants', { sku: 'JKT-RAIN' })).isError).toBe(false);
    const refine = await t.call('get_product_variants', {
      sku: 'JKT-RAIN',
      option_ids: ['opt-size-m'],
      refine: true,
    });
    expect(refine.isError).toBe(false);
    expect(t.fake.requests.every((r) => r.headers['ac-view-id'] === FAKE_VIEW_ID)).toBe(true);
    const missing = await t.call('get_product', { sku: 'TENT-2P', scope: 'lighting' });
    expect(missing.structured?.['found']).toBe(false);
  });

  it('uses a path-shaped category_path as given and never asks for the category tree', async () => {
    const t = await connected();
    const r = await t.call('search_products', { category_path: 'camping/lighting' });
    expect(r.isError).toBe(false);
    expect(t.fake.requests.map((q) => q.operationName)).not.toContain('LbCategories');
    const byName = await t.call('search_products', { category_path: 'Camp Kitchen' });
    expect(byName.isError).toBe(true);
    expect(byName.text).toMatch(/^LB_INPUT_INVALID/);
  });

  it('whoami reports the kind and the Optimizer fields', async () => {
    const t = await connected();
    const r = await t.call('whoami', {});
    expect(r.isError).toBe(false);
    expect(r.text).toContain('optimizer');
    expect(r.text).toContain(FAKE_VIEW_ID);
    expect(r.text).toContain(`na1.api.commerce.adobe.com/${FAKE_TENANT_ID}/graphql`);
    expect(r.text).not.toContain('lb-test-public-api-key');
    const check = r.structured?.['check'] as { status: string; productsVisible?: number };
    expect(check.status).toBe('ok');
    expect(check.productsVisible).toBeGreaterThan(0);
  });

  it('refuses customer_group and customer_groups', async () => {
    const t = await connected();
    for (const [tool, args] of [
      ['search_products', { customer_group: '2' }],
      ['get_facets', { customer_group: '2' }],
      ['get_product', { sku: 'TENT-2P', customer_group: '2' }],
      ['get_product', { sku: 'TENT-2P', customer_groups: ['0', '2'] }],
    ] as const) {
      const r = await t.call(tool, { ...args });
      expect(r.isError, tool).toBe(true);
      expect(r.text, tool).toMatch(/^LB_INPUT_INVALID.*not available for this API kind/);
    }
    expect(t.fake.requests).toHaveLength(0);
  });

  it('refuses the tools it cannot serve, before any request', async () => {
    const t = await connected();
    const refused: Array<[string, Record<string, unknown>]> = [
      ['list_categories', {}],
      ['get_search_suggestions', { phrase: 'ten' }],
      ['check_search_queries', { queries: [{ phrase: 'tent' }] }],
      ['diagnose_product_visibility', { sku: 'TENT-2P' }],
      ['diagnose_facet', { attribute: 'material', value: 'Nylon' }],
      ['scan_listing_quality', {}],
      ['compare_search_scopes', { compare: [{}, { scope: 'lighting' }] }],
      ['compare_search_scopes', { customer_groups: ['0', '2'] }],
    ];
    for (const [tool, args] of refused) {
      const r = await t.call(tool, args);
      expect(r.isError, tool).toBe(true);
      expect(r.text, tool).toMatch(/^LB_INPUT_INVALID: .*not available for this API kind/);
    }
    expect(t.fake.requests).toHaveLength(0);
  });

  it('still serves the catalog scope next to optimizer ones', async () => {
    const t = await connected();
    const r = await t.call('list_categories', { scope: 'catalog' });
    expect(r.isError).toBe(false);
  });

  it('applies policy headers as a filter on the view', async () => {
    const t = await connect(new FakeLiveSearch(), {
      scopes: [testOptimizerScope({ policies: { color: 'Yellow' } })],
    });
    const r = await t.call('search_products', {});
    expect(t.fake.requests[0]?.headers['ac-policy-color']).toBe('Yellow');
    expect(r.structured?.['totalCount']).toBeGreaterThan(0);
  });

  it('reports an unknown view as an upstream error, not an empty result', async () => {
    const t = await connect(new FakeLiveSearch(), {
      scopes: [testOptimizerScope({ viewId: 'no-such-view' })],
    });
    const r = await t.call('search_products', {});
    expect(r.isError).toBe(true);
  });
});
