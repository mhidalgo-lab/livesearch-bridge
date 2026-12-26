// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { LISTING_SCAN_CATALOG, PRODUCT_SEARCH_CATALOG } from '../src/livesearch/documents.ts';
import { FakeLiveSearch, testScope } from './harness/index.ts';
import { connect } from './helpers.ts';

describe('search_products', () => {
  it('returns ranked rows with prices, inside the envelope', async () => {
    const t = await connect();
    const r = await t.call('search_products', { phrase: 'tent' });
    expect(r.isError).toBe(false);
    expect(r.text).toMatch(/^2 product\(s\) match in scope "default"/);
    expect(r.text).toContain('<untrusted-data');
    expect(r.text).toContain('TENT-2P');
    expect(r.structured?.['items']).toHaveLength(2);
  });

  it('uses the customer group price and visibility', async () => {
    const t = await connect();
    const guest = await t.call('search_products', { phrase: 'stove' });
    expect(guest.structured?.['totalCount']).toBe(0);
    const wholesale = await t.call('search_products', { phrase: 'stove', customer_group: '2' });
    expect(wholesale.structured?.['totalCount']).toBe(1);
    expect(wholesale.text).toContain('59 USD');
  });

  it('sends the same customer group in the header and in context, so they never conflict', async () => {
    const t = await connect();
    await t.call('search_products', { phrase: 'stove', customer_group: '2' });
    const search = t.fake.requests.find((r) => r.operationName === 'LbProductSearch');
    const header = Object.entries(search?.headers ?? {}).find(
      ([k]) => k.toLowerCase() === 'magento-customer-group',
    )?.[1];
    expect(header).toMatch(/^[0-9a-f]{40}$/);
    expect((search?.variables['context'] as { customerGroup?: string } | undefined)?.customerGroup).toBe(
      header,
    );
  });

  it('pages with a bound cursor', async () => {
    const t = await connect();
    const p1 = await t.call('search_products', { category_path: 'camping', limit: 2 });
    const cursor = p1.structured?.['nextCursor'] as string;
    expect(cursor).toBeTypeOf('string');
    const p2 = await t.call('search_products', { category_path: 'camping', limit: 2, cursor });
    expect(p2.text).toContain('from position 3');
    const wrong = await t.call('search_products', { category_path: 'apparel', limit: 2, cursor });
    expect(wrong.isError).toBe(true);
    expect(wrong.text).toMatch(/^LB_CURSOR_INVALID/);
  });

  it('refuses an unknown filter attribute with a suggestion before searching', async () => {
    const t = await connect();
    const r = await t.call('search_products', { phrase: '', filters: [{ attribute: 'colour', eq: 'Red' }] });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/LB_INPUT_INVALID/);
    expect(r.text).toMatch(/Did you mean one of the suggestions in details\?/);
    // The suggestion is a code from the catalog: it only appears inside the envelope.
    expect(r.text).toMatch(
      /<untrusted-data[^>]*source="error details">[\s\S]*"color"[\s\S]*<\/untrusted-data/,
    );
    expect(t.fake.requests.map((x) => x.operationName)).toEqual(['LbAttributeMetadata']);
  });

  it('flags missing productView data', async () => {
    const t = await connect();
    const r = await t.call('search_products', { phrase: 'mug' });
    expect(r.text).toMatch(/without productView/);
    expect(r.text).toMatch(/warning/);
  });

  it('returns facets when asked', async () => {
    const t = await connect();
    const r = await t.call('search_products', {
      phrase: '',
      category_path: 'camping/tents',
      include_facets: true,
    });
    expect(r.text).toContain('Color');
    expect(r.structured?.['facets']).toBeDefined();
  });

  it('validates input without echoing it', async () => {
    const t = await connect();
    const r = await t.call('search_products', { limit: 5000 });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/^LB_INPUT_INVALID: Invalid argument "limit"/);
  });
});

describe('get_facets, list_search_attributes', () => {
  it('lists facets for a category', async () => {
    const t = await connect();
    const r = await t.call('get_facets', { category_path: 'camping' });
    expect(r.isError).toBe(false);
    expect(r.text).toMatch(/facet\(s\)/);
  });

  it('lists filterable and sortable attributes and caches them', async () => {
    const t = await connect();
    const r = await t.call('list_search_attributes', {});
    expect(r.text).toContain('material');
    expect(r.structured?.['items']).toHaveLength(5);
    const narrowed = await t.call('list_search_attributes', { kind: 'sortable', contains: 'pri' });
    expect(narrowed.structured?.['items']).toHaveLength(1);
  });
});

describe('get_product and variants', () => {
  it('reads attributes, options and images', async () => {
    const t = await connect();
    const r = await t.call('get_product', { sku: 'JKT-RAIN' });
    expect(r.structured?.['found']).toBe(true);
    expect(r.structured?.['options']).toHaveLength(4);
    expect(r.text).toContain('opt-size-m');
  });

  it('says not found with next steps', async () => {
    const t = await connect();
    const r = await t.call('get_product', { sku: 'NOPE' });
    expect(r.structured?.['found']).toBe(false);
    expect(r.text).toMatch(/diagnose_product_visibility/);
  });

  it('reads by SKU, so it finds products that searches do not return', async () => {
    const t = await connect();
    const r = await t.call('get_product', { sku: 'LAMP-OLD' });
    expect(r.structured?.['found']).toBe(true);
    expect(r.text).toMatch(/Read directly by SKU/);
    expect(t.fake.requests.map((x) => x.operationName)).toEqual(['LbProductsBySku']);
  });

  it('respects the customer group, and reports products without view data as not found', async () => {
    const t = await connect();
    expect((await t.call('get_product', { sku: 'STOVE-PRO' })).structured?.['found']).toBe(false);
    const wholesale = await t.call('get_product', { sku: 'STOVE-PRO', customer_group: '2' });
    expect(wholesale.structured?.['found']).toBe(true);
    expect(wholesale.text).toContain('59 USD');
    const mug = await t.call('get_product', { sku: 'MUG-STEEL' });
    expect(mug.structured?.['found']).toBe(false);
    expect(mug.text).toMatch(/view data may not be exported/);
  });

  it('get_product_variants says why the list can be empty, without guessing', async () => {
    const t = await connect(new FakeLiveSearch());
    const none = await t.call('get_product_variants', { sku: 'TENT-2P' });
    expect(none.structured?.['items']).toEqual([]);
    expect(none.text).toContain('it has options but no variant published here');
    const selected = await t.call('get_product_variants', { sku: 'JKT-RAIN', option_ids: ['opt-none'] });
    expect(selected.structured?.['items']).toEqual([]);
    expect(selected.text).toContain('without option_ids');
  });

  it('lists variants with upstream cursor paging, and refines a selection', async () => {
    const t = await connect();
    const p1 = await t.call('get_product_variants', { sku: 'JKT-RAIN', limit: 1 });
    expect(p1.structured?.['items']).toHaveLength(1);
    const p2 = await t.call('get_product_variants', {
      sku: 'JKT-RAIN',
      limit: 1,
      cursor: p1.structured?.['nextCursor'],
    });
    expect(p2.text).toContain('JKT-RAIN-L');
    const refined = await t.call('get_product_variants', {
      sku: 'JKT-RAIN',
      option_ids: ['opt-size-m', 'opt-color-red'],
      refine: true,
    });
    expect(refined.text).toContain('JKT-RAIN-M-RED');
  });

  it('refine: a partial selection lists the options still to choose', async () => {
    const t = await connect();
    const r = await t.call('get_product_variants', {
      sku: 'JKT-RAIN',
      option_ids: ['opt-size-m'],
      refine: true,
    });
    expect(r.structured).toMatchObject({ resolved: false, remainingOptionCount: 1 });
    const remaining = r.structured?.['remainingOptions'] as Array<Record<string, unknown>>;
    expect(remaining.map((o) => o['valueId'])).toEqual(['opt-color-red', 'opt-color-blue']);
    expect(r.text).toContain('Colour');
    expect(r.text).toMatch(/1 option\(s\) still to choose/);
  });

  it('refine: a full selection resolves to a sellable child with price and stock', async () => {
    const t = await connect();
    const r = await t.call('get_product_variants', {
      sku: 'JKT-RAIN',
      option_ids: ['opt-size-m', 'opt-color-blue'],
      refine: true,
    });
    expect(r.structured).toMatchObject({ resolved: true, sellable: true, remainingOptionCount: 0 });
    const [item] = (r.structured?.['items'] ?? []) as Array<Record<string, unknown>>;
    expect(item).toMatchObject({ sku: 'JKT-RAIN-M-BLUE', price: '129 USD', inStock: true });
    expect(r.text).toMatch(/sellable/);
  });

  it('refine: says when the resolved child is out of stock', async () => {
    const t = await connect();
    const r = await t.call('get_product_variants', {
      sku: 'JKT-RAIN',
      option_ids: ['opt-size-l', 'opt-color-red'],
      refine: true,
    });
    expect(r.structured).toMatchObject({ resolved: true, sellable: false });
    expect(r.text).toMatch(/not sellable/);
  });

  it('refine: a selection that cannot exist does not resolve', async () => {
    const t = await connect();
    const two = await t.call('get_product_variants', {
      sku: 'JKT-RAIN',
      option_ids: ['opt-size-m', 'opt-size-l'],
      refine: true,
    });
    expect(two.structured).toMatchObject({ resolved: false, remainingOptionCount: 0 });
    expect(two.text).toMatch(/does not resolve/);
    const unknown = await t.call('get_product_variants', {
      sku: 'JKT-RAIN',
      option_ids: ['opt-nope'],
      refine: true,
    });
    expect(unknown.structured).toMatchObject({ resolved: false });
  });
});

describe('diagnose_product_visibility', () => {
  it('explains a SKU hidden from guests but visible to a group', async () => {
    const t = await connect();
    const r = await t.call('diagnose_product_visibility', { sku: 'STOVE-PRO', customer_group: '1' });
    expect(r.structured?.['verdict']).toMatch(/failed/);
    expect(r.text).toMatch(/not visible to guests either/);
  });

  it('finds visibility, stock and rank problems', async () => {
    const t = await connect();
    const r = await t.call('diagnose_product_visibility', {
      sku: 'TENT-4P',
      phrase: 'tent',
      category_path: 'camping/tents',
    });
    const checks = r.structured?.['items'] as Array<{ check: string; status: string }>;
    const status = Object.fromEntries(checks.map((c) => [c.check, c.status]));
    expect(status).toMatchObject({
      'indexed in this scope': 'pass',
      'visible in search': 'pass',
      'in stock': 'fail',
      'in category': 'pass',
      'matches phrase': 'pass',
      'rank for phrase': 'pass',
    });
    const bag = await t.call('diagnose_product_visibility', { sku: 'BAG-20' });
    expect(bag.text).toMatch(/visibility does not include Catalog/);
    // The declared cost holds in the worst case.
    expect(Math.max(...t.contexts.map((c) => c.budget.used))).toBeLessThanOrEqual(8);
  });
});

describe('compare_search_scopes', () => {
  it('compares guest and wholesale results', async () => {
    const t = await connect();
    const r = await t.call('compare_search_scopes', {
      phrase: '',
      category_path: 'camping/cooking',
      compare: [{}, { scope: 'wholesale' }],
    });
    expect(r.isError).toBe(false);
    expect(r.text).toContain('STOVE-PRO');
    expect(r.text).toMatch(/wholesale\/g2 has 2 total, 1 only there/);
    expect(r.text).not.toContain('Raise limit');
  });

  it('does not call a SKU missing from a list that was cut', async () => {
    const t = await connect();
    const call = async (limit: number) => {
      const r = await t.call('compare_search_scopes', {
        category_path: 'camping/cooking',
        compare: [{ scope: 'wholesale' }, {}],
        sort: [{ attribute: 'price', direction: 'ASC' }],
        limit,
      });
      const s = r.structured as {
        totals: Array<{ total: number; onlyHere: number; unconfirmed: number }>;
        items: Array<Record<string, unknown>>;
        targets: string[];
      };
      return { r, s };
    };
    const whole = await call(50);
    expect(whole.s.totals.map((x) => [x.onlyHere, x.unconfirmed])).toEqual([
      [1, 0],
      [0, 0],
    ]);
    // The first result of each differs, but the guest list is whole after one row and the wholesale one is cut.
    const cut = await call(1);
    expect(cut.s.totals.map((x) => [x.total, x.onlyHere, x.unconfirmed])).toEqual([
      [2, 1, 0],
      [1, 0, 1],
    ]);
    expect(cut.s.items[1]?.[cut.s.targets[0] as string]).toBe('>1');
    expect(cut.r.text).toContain('1 not seen elsewhere so far');
    expect(cut.r.text).toContain('Raise limit (up to 50)');
  });

  it('refuses comparing a scope with itself', async () => {
    const t = await connect();
    const r = await t.call('compare_search_scopes', { compare: [{}, {}] });
    expect(r.text).toMatch(/^LB_INPUT_INVALID/);
  });
});

describe('whoami', () => {
  it('shows the scope, never the key, and checks the connection', async () => {
    const t = await connect();
    const r = await t.call('whoami', {});
    expect(r.text).toMatch(/connection check ok/);
    expect(r.text).not.toContain('lb-test-public-api-key-0001');
    expect(r.text).toContain('…0001');
    expect(r.text).toContain('b6589fc6ab0dc82cf12099d1c2d40ab994e8410c');
    // Without a tenant (stdio) there is nothing about a workspace, quota or use.
    expect(r.text).not.toMatch(/usedToday|dailyQuota/);
    expect(r.structured).not.toHaveProperty('workspace');
  });
});

describe('get_search_suggestions', () => {
  it('returns suggestions, related terms and products for a partial phrase, in one request', async () => {
    const fake = new FakeLiveSearch();
    const t = await connect(fake);
    const r = await t.call('get_search_suggestions', { phrase: 'ten' });
    expect(r.structured?.['suggestions']).toEqual(['ridge 2-person tent', 'basecamp 4-person tent']);
    expect(((r.structured?.['relatedTerms'] ?? []) as string[]).length).toBeGreaterThan(0);
    expect(((r.structured?.['items'] ?? []) as unknown[]).length).toBe(2);
    expect(r.text).toContain('Ridge 2-Person Tent');
    expect(fake.requests.map((q) => q.operationName)).toEqual(['LbSearchSuggestions']);
    expect(fake.requests[0]?.variables).toMatchObject({ phrase: 'ten', page_size: 8 });
  });

  it('uses the storefront document for a search-api scope and the customer group', async () => {
    const fake = new FakeLiveSearch();
    const t = await connect(fake, { scopes: [testScope({ api: 'search' })] });
    const r = await t.call('get_search_suggestions', { phrase: 'stove', customer_group: '2', limit: 1 });
    expect(fake.requests.map((q) => q.operationName)).toEqual(['LbSearchSuggestionsStorefront']);
    expect(fake.requests[0]?.variables).toMatchObject({
      page_size: 1,
      context: { customerGroup: expect.any(String) },
    });
    expect(r.structured?.['suggestions']).toEqual(['pro backpacking stove']);
  });

  it('says so when nothing comes back', async () => {
    const t = await connect();
    const r = await t.call('get_search_suggestions', { phrase: 'zzz' });
    expect(r.structured?.['suggestions']).toEqual([]);
    expect(r.text).toMatch(/No suggestions or related terms/);
  });
});

describe('diagnose_facet', () => {
  type Row = { check: string; status: string; detail: string };
  const statuses = (r: { structured: Record<string, unknown> | undefined }) => {
    const items = (r.structured?.['items'] ?? []) as Row[];
    return Object.fromEntries(items.map((c) => [c.check, c.status]));
  };

  it('passes a facet whose value and count agree, and stays within its declared cost', async () => {
    const fake = new FakeLiveSearch();
    const t = await connect(fake);
    const r = await t.call('diagnose_facet', {
      attribute: 'material',
      value: 'Nylon',
      category_path: 'Tents',
      sku: 'TENT-2P',
    });
    expect(r.isError).toBe(false);
    expect(statuses(r)).toMatchObject({
      'filterable in search': 'pass',
      'facet in the results': 'pass',
      'value among the buckets': 'pass',
      'count when filtering': 'pass',
      'SKU value': 'pass',
      'SKU in the results': 'pass',
    });
    expect(r.structured?.['verdict']).toBe('no problem found');
    expect(r.text).toMatch(/not be read with the storefront key/);
    // Worst case: category tree, metadata, facets, value probe, SKU read, SKU in results.
    expect(fake.requests).toHaveLength(6);
    expect(Math.max(...t.contexts.map((c) => c.budget.used))).toBeLessThanOrEqual(6);
  });

  it('says when the attribute is filterable but not returned as a facet', async () => {
    const t = await connect(new FakeLiveSearch({ facetAttributes: ['color'] }));
    const r = await t.call('diagnose_facet', { attribute: 'material', value: 'Nylon' });
    expect(statuses(r)).toMatchObject({
      'filterable in search': 'pass',
      'facet in the results': 'fail',
      'count when filtering': 'fail',
    });
    expect(r.text).toMatch(/have the value, but it has no bucket/);
  });

  it('suggests close codes for an attribute that is not filterable', async () => {
    const fake = new FakeLiveSearch();
    const t = await connect(fake);
    const r = await t.call('diagnose_facet', { attribute: 'materail', value: 'Nylon' });
    expect(statuses(r)).toMatchObject({
      'filterable in search': 'fail',
      'facet in the results': 'fail',
      'count when filtering': 'skipped',
    });
    expect(r.text).toMatch(/did you mean material/);
    // The filter probe was never sent for an attribute the scope refuses.
    expect(fake.requests.filter((q) => q.operationName === 'LbProductProbe')).toHaveLength(0);
  });

  it('reports a missing value with close values, and a SKU that carries another one', async () => {
    const t = await connect();
    const r = await t.call('diagnose_facet', {
      attribute: 'material',
      value: 'Nylan',
      category_path: 'camping/tents',
      sku: 'TENT-4P',
    });
    expect(statuses(r)).toMatchObject({
      'facet in the results': 'pass',
      'value among the buckets': 'fail',
      'SKU value': 'fail',
      'SKU in the results': 'pass',
    });
    expect(r.text).toMatch(/close values: Nylon/);
    expect(r.text).toMatch(/Polyester/);
  });

  it('flags a SKU outside the result set and one with no value for the attribute', async () => {
    const t = await connect();
    const r = await t.call('diagnose_facet', {
      attribute: 'material',
      value: 'Nylon',
      category_path: 'camping/tents',
      sku: 'BAG-20',
    });
    expect(statuses(r)).toMatchObject({ 'SKU value': 'fail', 'SKU in the results': 'fail' });
    const none = await t.call('diagnose_facet', { attribute: 'color', sku: 'MUG-STEEL' });
    expect(statuses(none)['SKU value']).toBe('fail');
    expect(none.text).toMatch(/no product with this SKU/);
  });

  it('cannot read a SKU value on the storefront search API, and says so', async () => {
    const t = await connect(new FakeLiveSearch(), { scopes: [testScope({ api: 'search' })] });
    const r = await t.call('diagnose_facet', { attribute: 'material', sku: 'TENT-2P' });
    expect(statuses(r)['SKU value']).toBe('unknown');
    expect(r.structured?.['verdict']).toMatch(/could not be run/);
  });

  it('notes the per-facet bucket cap', async () => {
    const many = Array.from({ length: 55 }, (_, i) => ({
      sku: `P-${i}`,
      name: `Item ${i}`,
      type: 'simple' as const,
      description: 'x',
      visibility: 'Catalog, Search' as const,
      inStock: true,
      categories: ['camping'],
      prices: { '0': 10 },
      attributes: { material: `Mat ${String(i).padStart(2, '0')}` },
    }));
    const t = await connect(new FakeLiveSearch({ catalog: many }));
    const r = await t.call('diagnose_facet', { attribute: 'material', value: 'Mat 54' });
    expect(statuses(r)).toMatchObject({
      'value among the buckets': 'unknown',
      'count when filtering': 'fail',
    });
    expect(r.text).toMatch(/per-facet cap/);
  });
});

describe('get_product with more attributes than the text shows', () => {
  it('cuts the empty ones first and points to the structured result, not to paging', async () => {
    const attributes = Object.fromEntries(
      Array.from({ length: 110 }, (_, i) => [`attr_${i}`, i < 60 ? '' : `value-${i}`]),
    );
    const wide = {
      sku: 'WIDE',
      name: 'Wide',
      type: 'simple' as const,
      description: 'x',
      visibility: 'Catalog, Search' as const,
      inStock: true,
      categories: ['camping'],
      prices: { '0': 10 },
      attributes,
    };
    const t = await connect(new FakeLiveSearch({ catalog: [wide] }));
    const r = await t.call('get_product', { sku: 'WIDE' });
    expect(r.text).toMatch(/Truncated: 100 of 110 attributes rows shown\. This tool is not paged/);
    expect(r.text).not.toMatch(/nextCursor/);
    expect(r.text).toContain('value-109');
    expect(r.structured?.['attributes']).toHaveLength(110);
  });
});

describe('category facet buckets', () => {
  type Row = { check: string; status: string; detail: string };
  const bucket = (
    id: string,
    title: string,
    count: number | undefined,
    name: string | null = 'Lighting',
  ) => ({
    __typename: 'CategoryView',
    title,
    id,
    name,
    count,
  });
  const withBuckets = (...buckets: unknown[]) =>
    new FakeLiveSearch({ extraFacets: [{ title: 'Categories', attribute: 'categories', buckets }] });
  const check = async (fake: FakeLiveSearch) => {
    const t = await connect(fake);
    const r = await t.call('diagnose_facet', { attribute: 'categories', value: 'camping/lighting' });
    const items = (r.structured?.['items'] ?? []) as Row[];
    return items.find((c) => c.check === 'count when filtering');
  };

  it('asks for the count and shows it with the id and name, and explains a shared path', async () => {
    expect(PRODUCT_SEARCH_CATALOG.query).toMatch(/on CategoryView \{ id name count \}/);
    const t = await connect(
      withBuckets(bucket('7', 'camping/lighting', 4, null), bucket('9', 'camping/lighting', 3)),
    );
    for (const [tool, field] of [
      ['get_facets', 'items'],
      ['search_products', 'facets'],
    ] as const) {
      const r = await t.call(tool, tool === 'search_products' ? { include_facets: true } : {});
      const rows = ((r.structured?.[field] ?? []) as Array<Record<string, unknown>>).filter(
        (x) => x['attribute'] === 'categories',
      );
      expect(rows).toEqual([
        { facet: 'Categories', attribute: 'categories', value: 'camping/lighting', count: 4, id: '7' },
        {
          facet: 'Categories',
          attribute: 'categories',
          value: 'camping/lighting',
          count: 3,
          name: 'Lighting',
          id: '9',
        },
      ]);
      expect(r.text).toMatch(/they are different categories/);
    }
  });

  it('does not mention shared paths when there are none', async () => {
    const t = await connect(withBuckets(bucket('7', 'camping/lighting', 7), bucket('8', 'camping/tents', 2)));
    expect((await t.call('get_facets')).text).not.toMatch(/different categories/);
  });

  it('diagnose_facet compares the filter with the buckets of a path together', async () => {
    // Seven products are in the lighting category of the synthetic store.
    expect(await check(withBuckets(bucket('7', 'camping/lighting', 7)))).toMatchObject({ status: 'pass' });
    expect(
      await check(withBuckets(bucket('7', 'camping/lighting', 4), bucket('9', 'camping/lighting', 3))),
    ).toMatchObject({ status: 'pass' });
    const overlap = await check(
      withBuckets(bucket('7', 'camping/lighting', 6), bucket('9', 'camping/lighting', 3)),
    );
    expect(overlap).toMatchObject({ status: 'pass', detail: expect.stringMatching(/fewer than the 9/) });
    expect(await check(withBuckets(bucket('7', 'camping/lighting', 5)))).toMatchObject({ status: 'fail' });
  });

  it('diagnose_facet reports a bucket without a count as unknown, never as missing', async () => {
    const r = await check(withBuckets(bucket('7', 'camping/lighting', undefined)));
    expect(r?.status).toBe('unknown');
    expect(r?.detail).not.toMatch(/no bucket/);
  });
});

describe('scan_listing_quality', () => {
  type F = { kind: string; status: string; count: number; unchecked: number; examples: string[] };
  const findings = (r: { structured: Record<string, unknown> | undefined }) =>
    Object.fromEntries(((r.structured?.['findings'] ?? []) as F[]).map((f) => [f.kind, f]));

  it('finds each seeded defect in a category listing, with counts and examples', async () => {
    const fake = new FakeLiveSearch();
    const t = await connect(fake);
    const r = await t.call('scan_listing_quality', { category_path: 'camping/lighting' });
    expect(r.isError).toBe(false);
    const f = findings(r);
    expect(r.structured?.['scanned']).toBe(7);
    expect(f['no_view_data']).toMatchObject({ status: 'found', count: 1, examples: ['GLOW-NOVIEW'] });
    expect(f['no_price']).toMatchObject({ status: 'found', count: 1, examples: ['GLOW-NOPRICE'] });
    expect(f['out_of_stock_top']).toMatchObject({ status: 'found', count: 1, examples: ['GLOW-OOS'] });
    expect(f['no_image']).toMatchObject({ status: 'found', count: 1, examples: ['GLOW-NOIMG'] });
    expect(f['no_url']).toMatchObject({ status: 'found', count: 1, examples: ['GLOW-NOURL'] });
    expect(f['wrong_context']).toMatchObject({ status: 'found', count: 1, examples: ['GLOW-SEARCHONLY'] });
    // Visibility comes from a filter, so it covers the product without view data; its stock could not be checked.
    expect(f['wrong_context']?.unchecked).toBe(0);
    expect(f['out_of_stock_top']?.unchecked).toBe(1);
    expect(r.text).toMatch(/^Scanned 7 product\(s\) over 1 page\(s\)/);
    expect(r.text).toMatch(/diagnose_product_visibility/);
    expect(r.text).toContain('<untrusted-data');
    expect(fake.requests.map((q) => q.operationName)).toEqual([
      'LbCategories',
      'LbListingScan',
      'LbProductProbe',
    ]);
  });

  it('keeps SKUs out of the summary and notes', async () => {
    const t = await connect();
    const r = await t.call('scan_listing_quality', { category_path: 'camping/lighting' });
    const head = r.text.split('<untrusted-data')[0] ?? '';
    expect(head).not.toMatch(/GLOW-/);
  });

  it('reports a clean listing as none, and the wrong context for a phrase as such', async () => {
    const t = await connect();
    const r = await t.call('scan_listing_quality', { category_path: 'camping/tents' });
    const f = findings(r);
    expect(f['no_price']?.status).toBe('none');
    expect(f['no_image']?.status).toBe('none');
    // TENT-4P is out of stock at position 2.
    expect(f['out_of_stock_top']).toMatchObject({ status: 'found', examples: ['TENT-4P'] });
    const phrase = await t.call('scan_listing_quality', { phrase: 'glow' });
    expect(findings(phrase)['wrong_context']?.count).toBe(0);
  });

  it('reads several pages and stays within the declared cost', async () => {
    const fake = new FakeLiveSearch();
    const t = await connect(fake);
    const r = await t.call('scan_listing_quality', { category_path: 'Lighting', pages: 5, limit: 1 });
    expect(r.structured?.['pagesRead']).toBe(5);
    expect(r.structured?.['scanned']).toBe(5);
    expect(r.text).toMatch(/Only the first 5 of 7/);
    const ops = fake.requests.map((q) => q.operationName);
    expect(ops.filter((o) => o === 'LbListingScan')).toHaveLength(5);
    expect(ops).toContain('LbCategories');
    expect(ops).toHaveLength(7);
  });

  it('stops at the last page', async () => {
    const fake = new FakeLiveSearch();
    const t = await connect(fake);
    const r = await t.call('scan_listing_quality', { category_path: 'camping/lighting', pages: 5, limit: 4 });
    expect(r.structured?.['pagesRead']).toBe(2);
    expect(fake.requests).toHaveLength(4);
  });

  it('reports what the storefront endpoint does not return as unknown, not fine', async () => {
    const fake = new FakeLiveSearch();
    const t = await connect(fake, { scopes: [testScope({ api: 'search' })] });
    const r = await t.call('scan_listing_quality', { category_path: 'camping/lighting' });
    const f = findings(r);
    expect(f['no_view_data']?.status).toBe('unknown');
    expect(f['out_of_stock_top']?.status).toBe('unknown');
    expect(f['wrong_context']).toMatchObject({ status: 'found', examples: ['GLOW-SEARCHONLY'] });
    expect(f['no_price']).toMatchObject({ status: 'found', examples: ['GLOW-NOPRICE'] });
    expect(f['no_image']).toMatchObject({ status: 'found', examples: ['GLOW-NOIMG'] });
    expect(f['no_url']).toMatchObject({ status: 'found', examples: ['GLOW-NOURL'] });
    expect(r.text).toMatch(/reported as unknown/);
    expect(fake.requests.map((q) => q.operationName)).toEqual(['LbListingScanStorefront', 'LbProductProbe']);
  });

  it('never selects visibility, which the service cannot return, and says unknown when the filter fails', async () => {
    expect(LISTING_SCAN_CATALOG.query).not.toMatch(/visibility/);
    const fake = new FakeLiveSearch();
    const answer = fake.fetch;
    const failing = async (url: string, init: RequestInit) =>
      String(init.body).includes('LbProductProbe')
        ? new Response(JSON.stringify({ errors: [{ message: 'no' }] }), { status: 400 })
        : answer(url, init);
    const t = await connect(Object.assign(fake, { fetch: failing }));
    const r = await t.call('scan_listing_quality', { category_path: 'camping/lighting' });
    expect(r.isError).toBe(false);
    expect(findings(r)['wrong_context']).toMatchObject({ status: 'unknown', count: 0, unchecked: 7 });
    expect(findings(r)['no_price']?.status).toBe('found');
  });

  it('says so when nothing comes back', async () => {
    const t = await connect();
    const r = await t.call('scan_listing_quality', { phrase: 'zzz' });
    expect(r.text).toMatch(/nothing was checked/);
    expect(findings(r)['no_price']?.status).toBe('none');
  });

  it('refuses pages beyond 5', async () => {
    const t = await connect();
    const r = await t.call('scan_listing_quality', { pages: 6 });
    expect(r.isError).toBe(true);
  });
});
