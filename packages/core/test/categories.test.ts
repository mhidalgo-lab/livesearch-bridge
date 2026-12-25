// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { ResponseCache, systemClock } from '../src/index.ts';
import { resolveInTree } from '../src/livesearch/categories.ts';
import { FakeLiveSearch, largeCategoryTree, testScope } from './harness/index.ts';
import { connect } from './helpers.ts';

const cache = () => new ResponseCache({ maxEntries: 100, maxBytes: 128 * 1024 * 1024, clock: systemClock });
const rows = <T = unknown>(r: { structured: Record<string, unknown> | undefined }): T[] =>
  (r.structured?.['items'] ?? []) as T[];
const ops = (fake: FakeLiveSearch, name: string) =>
  fake.requests.filter((r) => r.operationName === name).length;

describe('list_categories', () => {
  it('lists the tree a guest sees, sorted by path, with child counts', async () => {
    const t = await connect();
    const r = await t.call('list_categories', {});
    expect(r.isError).toBe(false);
    const items = r.structured?.['items'] as Array<{ path: string; children: number }>;
    expect(items.map((i) => i.path)).toContain('camping/tents');
    expect(items.map((i) => i.path)).not.toContain('trade-deals');
    expect(items.find((i) => i.path === 'camping')?.children).toBe(4);
    expect(r.text).toMatch(/category permissions/i);
  });

  it('shows categories only a customer group may see', async () => {
    const t = await connect();
    const r = await t.call('list_categories', { customer_group: '2' });
    const items = r.structured?.['items'] as Array<{ path: string }>;
    expect(items.map((i) => i.path)).toContain('trade-deals');
  });

  it('narrows by parent (path or name), depth and text', async () => {
    const t = await connect();
    const byPath = await t.call('list_categories', { parent_path: 'camping', depth: 1 });
    expect(rows<{ path: string }>(byPath).map((i) => i.path)).toEqual([
      'camping',
      'camping/cooking',
      'camping/lighting',
      'camping/sleeping-bags',
      'camping/tents',
    ]);
    const byName = await t.call('list_categories', { parent_path: 'Apparel' });
    expect(byName.structured?.['totalCount']).toBe(2);
    expect(byName.text).toMatch(/another letter case/);
    const tents = await t.call('list_categories', { parent_path: 'Sleeping Bags' });
    expect(tents.text).toMatch(/resolved from a category name/);
    const text = await t.call('list_categories', { contains: 'JACK' });
    expect(text.structured?.['totalCount']).toBe(2);
    const roots = await t.call('list_categories', { depth: 1 });
    expect(roots.structured?.['totalCount']).toBe(4);
  });

  it('pages over a large tree with one request', async () => {
    const fake = new FakeLiveSearch({ categories: largeCategoryTree(30_000) });
    const t = await connect(fake, { responseCache: cache() });
    const first = await t.call('list_categories', { limit: 100 });
    expect(first.structured?.['treeSize']).toBe(30_000);
    expect(first.structured?.['items']).toHaveLength(100);
    const next = await t.call('list_categories', { limit: 100, cursor: first.structured?.['nextCursor'] });
    expect(rows(next)).toHaveLength(100);
    expect(next.structured?.['page']).toBe(2);
    expect(ops(fake, 'LbCategories')).toBe(1);
    expect(next.meta?.['livesearch-bridge/result']).toMatchObject({
      upstreamRequests: 0,
      cache: { hits: 1 },
    });
  });

  it('keeps at most 50 000 rows and says the tree is partial', async () => {
    const fake = new FakeLiveSearch({ categories: largeCategoryTree(50_100) });
    const t = await connect(fake);
    const r = await t.call('list_categories', { limit: 10 });
    expect(r.isError).toBe(false);
    expect(r.structured?.['partial']).toBe(true);
    expect(r.structured?.['treeSize']).toBe(50_000);
    expect(r.text).toMatch(/Partial: the category tree has more than 50000 categories; 100 were left out/);
  });

  it('refuses a search-API scope, where category paths are used as given', async () => {
    const t = await connect(new FakeLiveSearch(), { scopes: [testScope({ api: 'search' })] });
    const r = await t.call('list_categories', {});
    expect(r.text).toMatch(/^LB_INPUT_INVALID: The category tree is served by the catalog-service API only/);
    const byPath = await t.call('search_products', { category_path: 'camping/tents' });
    expect(byPath.isError).toBe(false);
    expect(t.fake.requests.some((q) => q.operationName === 'LbCategories')).toBe(false);
    const byName = await t.call('search_products', { category_path: 'Camp Kitchen' });
    expect(byName.text).toMatch(/^LB_INPUT_INVALID: Category names can only be resolved/);
  });
});

describe('category names wherever a category path is taken', () => {
  const nodes = [
    { id: '10', name: 'Camping', path: 'camping', level: 2, parentId: '2', position: 1, roles: '' },
    { id: '11', name: 'Tents', path: 'camping/tents', level: 3, parentId: '10', position: 1, roles: '' },
    { id: '21', name: 'Jackets', path: 'apparel/jackets', level: 3, parentId: '20', position: 1, roles: '' },
    { id: '31', name: 'Jackets', path: 'kids/jackets', level: 3, parentId: '30', position: 1, roles: '' },
    {
      id: '41',
      name: "Women's Rain & Snow",
      path: 'women/rain',
      level: 3,
      parentId: '40',
      position: 1,
      roles: '',
    },
  ];

  it('prefers an exact path, then a name, then a unique partial match', () => {
    expect(resolveInTree(nodes, 'camping/tents')).toMatchObject({ path: 'camping/tents', how: 'path' });
    expect(resolveInTree(nodes, 'Camping/Tents')).toMatchObject({ path: 'camping/tents', how: 'path' });
    expect(resolveInTree(nodes, 'tents')).toMatchObject({ path: 'camping/tents', how: 'name' });
    expect(resolveInTree(nodes, 'womens rain and snow')).toMatchObject({ path: 'women/rain', how: 'name' });
    expect(resolveInTree(nodes, 'rain & snow')).toMatchObject({ path: 'women/rain', how: 'partial' });
  });

  it('reports ambiguity and unknown names', () => {
    expect(() => resolveInTree(nodes, 'Jackets')).toThrow(/matches 2 categories/);
    expect(() => resolveInTree(nodes, 'Hiking Boots')).toThrow(/No category matches/);
    expect(resolveInTree(nodes, 'hiking/boots')).toMatchObject({ path: 'hiking/boots', how: 'as-given' });
  });

  it('takes a name several categories share when they have the same path', () => {
    const twin = { ...(nodes.find((n) => n.path === 'camping/tents') as (typeof nodes)[number]), id: 'twin' };
    expect(resolveInTree([...nodes, twin], 'tents')).toMatchObject({ path: 'camping/tents', how: 'name' });
  });

  it('puts the resolved category in the structured result too', async () => {
    const t = await connect();
    const category = { input: 'Camp Kitchen', path: 'camping/cooking', name: 'Camp Kitchen' };
    for (const [tool, args] of [
      ['search_products', {}],
      ['get_facets', {}],
      ['scan_listing_quality', {}],
      ['diagnose_facet', { attribute: 'material' }],
      ['diagnose_product_visibility', { sku: 'MUG-STEEL' }],
      ['compare_search_scopes', { customer_groups: ['0', '2'] }],
    ] as const) {
      const r = await t.call(tool, { ...args, category_path: 'Camp Kitchen' });
      expect(r.structured?.['category'], tool).toEqual(category);
    }
    const listed = await t.call('list_categories', { parent_path: 'Camp Kitchen' });
    expect(listed.text).toContain('parent_path was resolved');
    expect(listed.text).not.toContain('category_path');
    expect(listed.structured?.['category']).toEqual(category);
    const exact = await t.call('search_products', { category_path: 'camping/cooking' });
    expect(exact.structured).not.toHaveProperty('category');
  });

  it('search_products takes a category name and shows the path it used', async () => {
    const t = await connect();
    const r = await t.call('search_products', { category_path: 'Camp Kitchen' });
    expect(r.isError).toBe(false);
    expect(r.text).toContain('MUG-STEEL');
    expect(r.text).toMatch(/source="category"/);
    const search = t.fake.requests.find((q) => q.operationName === 'LbProductSearch');
    expect(search?.variables['filter']).toEqual([{ attribute: 'categoryPath', eq: 'camping/cooking' }]);
    expect(Math.max(...t.contexts.map((c) => c.budget.used))).toBeLessThanOrEqual(3);
  });

  it('gives candidates inside the envelope when a name is ambiguous', async () => {
    const t = await connect();
    const r = await t.call('get_facets', { category_path: 'Jackets' });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/^LB_AMBIGUOUS/);
    expect(r.text).toMatch(/<untrusted-data[^>]*>[\s\S]*kids\/jackets[\s\S]*<\/untrusted-data/);
  });

  it('refuses an unknown name and searches an unknown path as given', async () => {
    const t = await connect();
    const unknownName = await t.call('search_products', { category_path: 'Hiking Boots' });
    expect(unknownName.text).toMatch(/^LB_NOT_FOUND/);
    const unknownPath = await t.call('search_products', { category_path: 'hiking/boots' });
    expect(unknownPath.isError).toBe(false);
    expect(unknownPath.text).toMatch(/not in the category tree/);
  });

  it('resolves names in diagnose_product_visibility and compare_search_scopes', async () => {
    const t = await connect();
    const d = await t.call('diagnose_product_visibility', { sku: 'TENT-2P', category_path: 'Tents' });
    const status = Object.fromEntries(
      rows<{ check: string; status: string }>(d).map((c) => [c.check, c.status]),
    );
    expect(status['in category']).toBe('pass');
    const c = await t.call('compare_search_scopes', {
      category_path: 'camp kitchen',
      compare: [{}, { scope: 'wholesale' }],
    });
    expect(c.text).toContain('STOVE-PRO');
  });
});

describe('response cache', () => {
  it('reuses responses within one scope and costs nothing on a hit', async () => {
    const fake = new FakeLiveSearch();
    const t = await connect(fake, { responseCache: cache() });
    await t.call('search_products', { phrase: 'tent' });
    const again = await t.call('search_products', { phrase: 'tent' });
    expect(ops(fake, 'LbProductSearch')).toBe(1);
    expect(again.meta?.['livesearch-bridge/result']).toMatchObject({
      upstreamRequests: 0,
      cache: { hits: 1, maxAgeSeconds: 0 },
    });
  });

  it('never shares an entry across scopes or customer groups', async () => {
    const fake = new FakeLiveSearch();
    const t = await connect(fake, { responseCache: cache() });
    await t.call('search_products', { phrase: 'stove' });
    const wholesale = await t.call('search_products', { phrase: 'stove', scope: 'wholesale' });
    const group = await t.call('search_products', { phrase: 'stove', customer_group: '2' });
    expect(ops(fake, 'LbProductSearch')).toBe(3);
    expect(wholesale.text).toContain('STOVE-PRO');
    expect(group.meta?.['livesearch-bridge/result']).not.toHaveProperty('cache');
  });

  it('does not cache errors', async () => {
    const fake = new FakeLiveSearch();
    const t = await connect(fake, { responseCache: cache() });
    await t.call('search_products', { filters: [{ attribute: 'nope', eq: 'x' }] });
    await t.call('search_products', { filters: [{ attribute: 'nope', eq: 'x' }] });
    expect(ops(fake, 'LbProductSearch')).toBe(0);
  });

  it('expires entries and evicts by size', () => {
    let now = 0;
    const c = new ResponseCache({ maxEntries: 2, maxBytes: 1000, clock: { now: () => now } });
    c.set('a', 1, 100, 10);
    now = 50;
    expect(c.get('a')).toEqual({ value: 1, ageMs: 50 });
    now = 100;
    expect(c.get('a')).toBeUndefined();
    c.set('b', 2, 100, 10);
    c.set('c', 3, 100, 10);
    c.set('d', 4, 100, 10);
    expect(c.size).toBe(2);
    expect(c.get('b')).toBeUndefined();
    c.set('big', 5, 100, 300);
    expect(c.get('big')).toBeUndefined();
    c.set('e', 6, 100, 240);
    c.set('f', 7, 100, 240);
    expect(c.bytes).toBeLessThanOrEqual(1000);
  });
});
