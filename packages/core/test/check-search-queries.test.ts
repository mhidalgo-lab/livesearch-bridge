// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { checkSearchQueries } from '../src/tools/search/check-search-queries.ts';
import { FakeLiveSearch, testContext } from './harness/index.ts';
import { connect } from './helpers.ts';

interface Item {
  query: number;
  status: string;
  totalCount?: number;
  zeroResults?: boolean;
  topSkus: string[];
  expected: Array<{ sku: string; rank: number | null; ok: boolean }>;
  suggestions?: string[];
  failed: string[];
}

const items = (r: { structured: Record<string, unknown> | undefined }) =>
  (r.structured?.['items'] ?? []) as Item[];
const searches = (fake: FakeLiveSearch) =>
  fake.requests.filter((r) => r.operationName === 'LbCheckSearchQuery').length;

describe('check_search_queries', () => {
  it('reports counts, ranks, zero results and pass or fail per query', async () => {
    const t = await connect();
    const r = await t.call('check_search_queries', {
      queries: [
        { phrase: 'tent', expect_skus: ['TENT-2P'], max_rank: 5 },
        { phrase: 'tent', expect_skus: ['STOVE-PRO'] },
        { phrase: 'tent', min_results: 5 },
        { phrase: 'zzzz' },
        { phrase: 'zzzz', min_results: 0 },
      ],
    });
    expect(r.isError).toBe(false);
    const [a, b, c, d, e] = items(r) as [Item, Item, Item, Item, Item];
    expect(a.status).toBe('pass');
    expect(a.expected).toEqual([{ sku: 'TENT-2P', rank: 1, ok: true }]);
    expect(a.topSkus).toContain('TENT-2P');
    expect(b.status).toBe('fail');
    expect(b.expected[0]).toEqual({ sku: 'STOVE-PRO', rank: null, ok: false });
    expect(b.failed).toEqual(['expect_skus']);
    expect(c.failed).toEqual(['min_results']);
    expect(d).toMatchObject({ status: 'fail', totalCount: 0, zeroResults: true });
    expect(e.status).toBe('pass');
    expect(r.structured).toMatchObject({ passed: 2, failed: 3, notRun: [] });
    expect(r.text).toMatch(/2 of 5 queries pass, 3 fail/);
    expect(searches(t.fake)).toBe(5);
  });

  it('fails an expected SKU that ranks beyond max_rank', async () => {
    const t = await connect();
    const r = await t.call('check_search_queries', {
      queries: [{ phrase: '', category_path: 'camping', expect_skus: ['MUG-STEEL'], max_rank: 1 }],
    });
    const [a] = items(r) as [Item];
    expect(a.status).toBe('fail');
    // Found, but below max_rank.
    expect(a.expected[0]).toEqual({ sku: 'MUG-STEEL', rank: 4, ok: false });
  });

  it('lists suggestions when a query has no results', async () => {
    const t = await connect();
    const r = await t.call('check_search_queries', {
      queries: [{ phrase: 'tent', category_path: 'camping/cooking' }],
    });
    const [a] = items(r) as [Item];
    expect(a.zeroResults).toBe(true);
    expect(a.suggestions?.length).toBeGreaterThan(0);
    expect(r.text).toContain('<untrusted-data');
  });

  it('resolves category names with one tree read for the whole call', async () => {
    const t = await connect();
    const r = await t.call('check_search_queries', {
      queries: [
        { phrase: '', category_path: 'Camp Kitchen' },
        { phrase: 'mug', category_path: 'Camp Kitchen' },
        { phrase: 'mug', category_path: 'camping/cooking' },
      ],
    });
    expect(items(r).map((i) => i.status)).toEqual(['pass', 'pass', 'pass']);
    expect(t.fake.requests.filter((q) => q.operationName === 'LbCategories')).toHaveLength(1);
    expect(r.text).toMatch(/source="category"|category/);
  });

  it('records a category that cannot be resolved as an error for that query only', async () => {
    const t = await connect();
    const r = await t.call('check_search_queries', {
      queries: [{ phrase: 'tent', category_path: 'No Such Category' }, { phrase: 'tent' }],
    });
    const [a, b] = items(r) as [Item, Item];
    expect(a.status).toBe('error');
    expect(b.status).toBe('pass');
  });

  it('never exceeds its declared cost: 20 queries with category names, cold', async () => {
    const t = await connect();
    const queries = Array.from({ length: 20 }, (_, i) => ({
      phrase: i % 2 ? 'tent' : '',
      category_path: 'Camp Kitchen',
    }));
    const r = await t.call('check_search_queries', { queries });
    expect(r.isError).toBe(false);
    const used = Math.max(...t.contexts.map((c) => c.budget.used));
    expect(used).toBeLessThanOrEqual(20);
    // One of the 20 requests went to the category tree, so one query could not run.
    expect(t.fake.requests.filter((q) => q.operationName === 'LbCategories')).toHaveLength(1);
    expect(searches(t.fake)).toBe(19);
    expect(r.structured?.['notRun']).toEqual([19]);
    expect(r.text).toMatch(/Partial: 1 of 20/);
    expect(items(r)[19]?.status).toBe('not_run');
  });

  it('runs all 20 plain queries', async () => {
    const t = await connect();
    const r = await t.call('check_search_queries', {
      queries: Array.from({ length: 20 }, () => ({ phrase: 'tent' })),
    });
    expect(searches(t.fake)).toBe(20);
    expect(r.structured?.['passed']).toBe(20);
  });

  it('stops early when the call budget is smaller, naming the queries not run', async () => {
    const fake = new FakeLiveSearch();
    const ctx = testContext({ fetch: fake.fetch, limits: { callBudget: 3 } });
    const args = checkSearchQueries.inputSchema.parse({
      queries: Array.from({ length: 6 }, () => ({ phrase: 'tent' })),
    });
    const out = await checkSearchQueries.handler(args, ctx);
    expect(ctx.budget.used).toBe(3);
    expect((out.structured as Record<string, unknown> | undefined)?.['notRun']).toEqual([3, 4, 5]);
    expect(out.text).toMatch(/Partial: 3 of 6/);
    expect(out.text).toMatch(/source="not run"|not run/);
  });

  it('refuses bad input without echoing it', async () => {
    const t = await connect();
    const none = await t.call('check_search_queries', { queries: [] });
    expect(none.isError).toBe(true);
    const many = await t.call('check_search_queries', {
      queries: Array.from({ length: 21 }, () => ({ phrase: 'a' })),
    });
    expect(many.isError).toBe(true);
    const skus = await t.call('check_search_queries', {
      queries: [{ phrase: 'a', expect_skus: Array.from({ length: 11 }, (_, i) => `S${i}`) }],
    });
    expect(skus.isError).toBe(true);
  });

  it('keeps caller phrases and SKUs inside data blocks', async () => {
    const t = await connect();
    const r = await t.call('check_search_queries', {
      queries: [{ phrase: 'CANARY-PHRASE-1', expect_skus: ['CANARY-SKU-1'] }],
    });
    const outside = r.text.replace(
      /<untrusted-data id="([0-9a-f]{16})"[^>]*>[\s\S]*?<\/untrusted-data id="\1">/g,
      '',
    );
    expect(outside).not.toContain('CANARY-');
    expect(r.text).toContain('CANARY-PHRASE-1');
  });
});
