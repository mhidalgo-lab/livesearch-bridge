// SPDX-License-Identifier: Apache-2.0
// Answers with gaps: a null result, null items or a zero beside field errors never become a definite "no", and a gap
// never moves the products after it up.
import { describe, expect, it } from 'vitest';
import { matched, rankIn, readSearch } from '../src/livesearch/search-read.ts';
import { FakeLiveSearch } from './harness/index.ts';
import { connect } from './helpers.ts';

const errors = [{ message: 'Exception while fetching data', path: ['productSearch'] }];
const item = (sku: string) => ({ product: { sku } });
const search = (total_count: number | null, items: unknown[] | null, withErrors = false) => ({
  data: { productSearch: { total_count, items } },
  ...(withErrors ? { errors } : {}),
});
const NOTHING = { data: { productSearch: null }, errors };

/** Answers the product searches in order (the last one repeats); everything else is the normal fake. */
function answering(...bodies: unknown[]): FakeLiveSearch {
  const fake = new FakeLiveSearch();
  const normal = fake.fetch;
  let n = 0;
  return Object.defineProperty(fake, 'fetch', {
    value: async (url: string, init: RequestInit) => {
      if (!/LbProductProbe|LbCheckSearchQuery|LbProductSearch/.test(String(init.body)))
        return normal(url, init);
      return Response.json(bodies[Math.min(n++, bodies.length - 1)]);
    },
  });
}

const rows = (r: { structured: Record<string, unknown> | undefined }) =>
  r.structured?.['items'] as Array<Record<string, unknown>>;

describe('readSearch', () => {
  const read = (result: unknown, warnings: unknown[] = [], size = 20) =>
    readSearch(result as never, warnings, size, (i: { sku?: string }) => i.sku);

  it('tells an empty result from one that was not read', () => {
    expect(matched(read({ total_count: 0, items: [] }))).toBe(false);
    expect(matched(read({ total_count: 0, items: [] }, errors))).toBeUndefined();
    expect(matched(read(null))).toBeUndefined();
    expect(matched(read({ total_count: 3, items: null }, errors))).toBe(true);
    expect(matched(read({ items: [{ sku: 'A' }] }))).toBe(true);
  });

  it('keeps positions, and says absent only for a window without gaps', () => {
    const gap = read({ total_count: 2, items: [null, { sku: 'B' }] });
    expect(rankIn(gap, 'B')).toBe(2);
    expect(rankIn(gap, 'A')).toBeUndefined();
    const whole = read({ total_count: 40, items: [{ sku: 'B' }] });
    expect(rankIn(whole, 'A')).toBeNull();
    // Fewer items than asked for proves nothing once the answer also carries errors.
    expect(rankIn(read({ total_count: 40, items: [{ sku: 'B' }] }, errors), 'A')).toBeUndefined();
    expect(rankIn(read({ total_count: 40, items: [] }), 'A')).toBeUndefined();
  });
});

describe('tools on an incomplete answer', () => {
  it('diagnose_product_visibility reports unknown, not "not indexed"', async () => {
    const t = await connect(answering(NOTHING));
    const r = await t.call('diagnose_product_visibility', { sku: 'TENT-2P' });
    expect(rows(r)).toEqual([
      {
        check: 'indexed in this scope',
        status: 'unknown',
        detail: 'could not be checked (the answer was incomplete)',
      },
    ]);
    expect(r.text).not.toContain('Likely causes when a SKU is not indexed');
  });

  it('diagnose_product_visibility keeps the real rank behind a gap', async () => {
    const t = await connect(
      answering(search(2, [item('TENT-2P')]), search(2, [null, item('TENT-2P')], true)),
    );
    const ranked = await t.call('diagnose_product_visibility', { sku: 'TENT-2P', phrase: 'tent' });
    expect(rows(ranked).find((c) => c['check'] === 'rank for phrase')).toMatchObject({
      status: 'pass',
      detail: 'position 2 of 2',
    });
  });

  it('diagnose_facet reports unknown for a result that did not come back', async () => {
    const t = await connect(answering(NOTHING));
    const r = await t.call('diagnose_facet', { attribute: 'color', value: 'Blue', phrase: 'tent' });
    const status = Object.fromEntries(rows(r).map((c) => [c['check'], c['status']]));
    expect(status['facet in the results']).toBe('unknown');
    expect(status['count when filtering']).toBe('unknown');
  });

  it('check_search_queries: unknown, unless what was read proves a pass or a failure', async () => {
    const check = async (body: unknown, query: Record<string, unknown>) => {
      const t = await connect(answering(body));
      const r = await t.call('check_search_queries', { queries: [{ phrase: 'q', ...query }] });
      return { item: rows(r)[0] as Record<string, unknown>, structured: r.structured, text: r.text };
    };
    const none = await check(NOTHING, { expect_skus: ['B'] });
    expect(none.item).toMatchObject({
      status: 'unknown',
      failed: [],
      expected: [{ sku: 'B', rank: null, ok: false, unknown: true }],
    });
    expect(none.item).not.toHaveProperty('zeroResults');
    expect(none.structured).toMatchObject({ passed: 0, failed: 0, unknown: 1 });
    expect(none.text).toContain('0 of 1 queries pass, 0 fail, 1 unknown');
    // Nothing was read, so "an empty result is fine" is not met either.
    expect((await check(NOTHING, { min_results: 0 })).item['status']).toBe('unknown');
    // The gap is position 1, with or without an error beside it.
    for (const withErrors of [true, false]) {
      const gap = search(2, [null, item('B')], withErrors);
      expect((await check(gap, { expect_skus: ['B'], max_rank: 1 })).item).toMatchObject({
        status: 'fail',
        expected: [{ sku: 'B', rank: 2, ok: false }],
      });
      expect((await check(gap, { expect_skus: ['B'] })).item['status']).toBe('pass');
      expect((await check(gap, { expect_skus: ['A'] })).item['status']).toBe('unknown');
      expect((await check(gap, { expect_skus: ['A'], min_results: 5 })).item).toMatchObject({
        status: 'fail',
        failed: ['min_results'],
      });
    }
  });

  it('compare_search_scopes shows positions as returned and never calls an unread SKU missing', async () => {
    const t = await connect(answering(search(2, [null, item('B')], true), search(2, [item('A'), item('B')])));
    const r = await t.call('compare_search_scopes', { phrase: 'q', customer_groups: ['0', '1'] });
    expect(rows(r)).toEqual([
      { sku: 'B', 'group 0': 2, 'group 1': 2 },
      { sku: 'A', 'group 0': '?', 'group 1': 1 },
    ]);
    expect(r.structured?.['totals']).toMatchObject([
      { onlyHere: 0, unconfirmed: 0 },
      { onlyHere: 0, unconfirmed: 1 },
    ]);
    expect(r.text).toContain('A cell with "?"');
  });

  it('whoami does not call the connection ok without a usable result', async () => {
    const r = await (await connect(answering(NOTHING))).call('whoami', {});
    expect(r.text).toContain('connection check incomplete');
  });

  it('missing attribute metadata is an error, not an empty list', async () => {
    const fake = new FakeLiveSearch();
    Object.defineProperty(fake, 'fetch', {
      value: async () => Response.json({ data: { attributeMetadata: null }, errors }),
    });
    const r = await (await connect(fake)).call('list_search_attributes', {});
    expect(r.isError).toBe(true);
    expect(r.text).toContain('LB_UPSTREAM_ERROR');
  });
});
