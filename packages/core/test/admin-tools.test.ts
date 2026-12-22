// SPDX-License-Identifier: Apache-2.0
// The admin read tools list_synonyms and get_search_performance (ADR-0020) against the fake admin API.
import { describe, expect, it } from 'vitest';
import { ErrorCode, LbError, type ToolContext } from '../src/index.ts';
import { getSearchPerformance, resolveWindow } from '../src/tools/admin/get-search-performance.ts';
import { listSynonyms } from '../src/tools/admin/list-synonyms.ts';
import { AdminFieldError, FakeLiveSearch, testAdminScope, testContext, testScope } from './harness/index.ts';

// 2026-12-20 12:00 UTC
const NOW = Date.UTC(2026, 11, 20, 12, 0, 0);
const clock = { now: () => NOW };

async function setup(
  fake = new FakeLiveSearch({ admin: { now: () => NOW / 1000 } }),
  scopes?: Parameters<typeof testContext>[0]['scopes'],
) {
  const ctx = testContext({
    fetch: fake.fetch,
    clock,
    scopes: scopes ?? [await testAdminScope()],
  });
  return { fake, ctx };
}

const run = (tool: typeof listSynonyms, ctx: ToolContext, args: Record<string, unknown>) =>
  tool.handler(tool.inputSchema.parse(args) as never, ctx) as Promise<{
    text: string;
    structured: Record<string, unknown>;
  }>;

async function failure(p: Promise<unknown>): Promise<LbError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof LbError) return e;
    throw e;
  }
  throw new Error('expected an LbError');
}

const manyGroups = (n: number) => ({
  synonymsGroups: Array.from({ length: n }, (_, i) => ({
    id: `g${i}`,
    type: i % 2 === 0 ? 'EQUIVALENT' : 'ONE_WAY',
    anchor: i % 2 === 0 ? null : `anchor${i}`,
    terms: [`t${i}a`, `t${i}b`],
  })),
});

describe('list_synonyms', () => {
  it('declares group admin, kind read and cost 1', () => {
    expect([listSynonyms.group, listSynonyms.kind, listSynonyms.cost]).toEqual(['admin', 'read', 1]);
  });

  it('lists one-way and two-way groups with the raw type', async () => {
    const { fake, ctx } = await setup();
    const r = await run(listSynonyms, ctx, {});
    const items = r.structured['items'];
    expect(items).toEqual([
      {
        id: 'syn-1',
        kind: 'equivalent',
        type: 'EQUIVALENT',
        anchor: '',
        terms: ['tent', 'shelter', 'bivvy'],
      },
      { id: 'syn-2', kind: 'one_way', type: 'ONE_WAY', anchor: 'jacket', terms: ['parka', 'anorak'] },
    ]);
    expect(r.text).toContain('<untrusted-data');
    expect(r.text.split('\n')[0]).not.toMatch(/parka|jacket|tent/);
    expect(fake.admin.requests).toHaveLength(1);
    expect(ctx.budget.used).toBeLessThanOrEqual(listSynonyms.cost);
  });

  it('filters by term (anchor or terms, any case) and by type', async () => {
    const { ctx } = await setup();
    const byTerm = await run(listSynonyms, ctx, { term: 'PARKA' });
    expect((byTerm.structured['items'] as Array<{ id: string }>).map((g) => g.id)).toEqual(['syn-2']);
    const byAnchor = await run(listSynonyms, ctx, { term: 'Jack' });
    expect(byAnchor.structured['totalCount']).toBe(1);
    const oneWay = await run(listSynonyms, ctx, { type: 'one_way' });
    expect((oneWay.structured['items'] as Array<{ id: string }>).map((g) => g.id)).toEqual(['syn-2']);
    const twoWay = await run(listSynonyms, ctx, { type: 'equivalent', term: 'shelter' });
    expect((twoWay.structured['items'] as Array<{ id: string }>).map((g) => g.id)).toEqual(['syn-1']);
  });

  it('reads kind from the type: an equivalent group may have an anchor', async () => {
    const { fake, ctx } = await setup();
    fake.admin.setAnswer('synonyms', {
      synonymsGroups: [{ id: 'x', type: 'EQUIVALENT', anchor: 'tent', terms: ['shelter'] }],
    });
    const r = await run(listSynonyms, ctx, { type: 'equivalent' });
    expect(r.structured['items']).toEqual([
      { id: 'x', kind: 'equivalent', type: 'EQUIVALENT', anchor: 'tent', terms: ['shelter'] },
    ]);
    expect((await run(listSynonyms, ctx, { type: 'one_way' })).structured['totalCount']).toBe(0);
  });

  it('reports an unknown type as given and still reads kind from the anchor', async () => {
    const { fake, ctx } = await setup();
    fake.admin.setAnswer('synonyms', {
      synonymsGroups: [{ id: 'x', type: 'SOMETHING_NEW', anchor: null, terms: ['a'] }],
    });
    const r = await run(listSynonyms, ctx, {});
    expect(r.structured['items']).toEqual([
      { id: 'x', kind: 'equivalent', type: 'SOMETHING_NEW', anchor: '', terms: ['a'] },
    ]);
    expect(r.text).toMatch(/type value this tool does not know/);
  });

  it('pages with a cursor bound to the question', async () => {
    const { fake, ctx } = await setup();
    fake.admin.setAnswer('synonyms', manyGroups(5));
    const first = await run(listSynonyms, ctx, { limit: 2 });
    expect((first.structured['items'] as unknown[]).length).toBe(2);
    const cursor = first.structured['nextCursor'] as string;
    expect(cursor).toBeTruthy();
    const second = await run(listSynonyms, ctx, { limit: 2, cursor });
    expect((second.structured['items'] as Array<{ id: string }>).map((g) => g.id)).toEqual(['g2', 'g3']);
    const third = await run(listSynonyms, ctx, { cursor: second.structured['nextCursor'] as string });
    expect((third.structured['items'] as Array<{ id: string }>).map((g) => g.id)).toEqual(['g4']);
    expect(third.structured['nextCursor']).toBeUndefined();
    const other = await failure(run(listSynonyms, ctx, { cursor, term: 'x' }));
    expect(other.code).toBe(ErrorCode.CursorInvalid);
  });

  it('says so when there are no synonyms or none match', async () => {
    const { fake, ctx } = await setup();
    fake.admin.setAnswer('synonyms', { synonymsGroups: [] });
    const empty = await run(listSynonyms, ctx, {});
    expect(empty.structured['items']).toEqual([]);
    expect(empty.text).toMatch(/No synonym groups are configured/);
    fake.admin.setAnswer('synonyms', null);
    expect((await run(listSynonyms, ctx, {})).structured['groupCount']).toBe(0);
    const none = await run(listSynonyms, (await setup()).ctx, { term: 'zzz' });
    expect(none.text).toMatch(/No synonym group matches/);
  });

  it('refuses a scope without an admin credential, naming the scope', async () => {
    const { ctx } = await setup(undefined, [testScope()]);
    const e = await failure(run(listSynonyms, ctx, {}));
    expect(e.code).toBe(ErrorCode.InputInvalid);
    expect(e.message).toContain('default');
  });

  it('maps an unknown environment to LB_UPSTREAM_REJECTED', async () => {
    const { fake, ctx } = await setup();
    fake.admin.setAnswer('synonyms', new AdminFieldError('Unknown environment'));
    const e = await failure(run(listSynonyms, ctx, {}));
    expect(e.code).toBe(ErrorCode.UpstreamRejected);
  });
});

describe('resolveWindow', () => {
  it('defaults to the last 30 full days ending yesterday', () => {
    expect(resolveWindow({}, NOW)).toMatchObject({ from: '2026-11-20', to: '2026-12-20', days: 30 });
  });
  it('treats to as exclusive: one day is D to D+1', () => {
    expect(resolveWindow({ from: '2026-11-01', to: '2026-11-02' }, NOW).days).toBe(1);
  });
  it('refuses from >= to, a future start, an impossible date and a span over 366 days', () => {
    const bad = (a: { from?: string; to?: string }) => {
      try {
        resolveWindow(a, NOW);
      } catch (e) {
        return (e as LbError).code;
      }
      return 'ok';
    };
    expect(bad({ from: '2026-11-02', to: '2026-11-02' })).toBe(ErrorCode.InputInvalid);
    expect(bad({ from: '2026-11-03', to: '2026-11-02' })).toBe(ErrorCode.InputInvalid);
    expect(bad({ from: '2026-12-25', to: '2026-12-30' })).toBe(ErrorCode.InputInvalid);
    expect(bad({ from: '2026-02-31' })).toBe(ErrorCode.InputInvalid);
    expect(bad({ from: '2025-11-01', to: '2026-12-01' })).toBe(ErrorCode.InputInvalid);
    expect(bad({ from: '2025-12-20', to: '2026-12-20' })).toBe('ok'); // 365 days
  });
  it('warns, not refuses, about old windows and unfinished days', () => {
    expect(resolveWindow({ from: '2025-06-01', to: '2025-07-01' }, NOW).notes.join(' ')).toMatch(/12 months/);
    expect(resolveWindow({ from: '2026-12-01', to: '2026-12-21' }, NOW).notes.join(' ')).toMatch(
      /not finished/,
    );
    expect(resolveWindow({ from: '2026-12-20' }, NOW)).toMatchObject({ to: '2026-12-21', days: 1 });
  });
});

describe('get_search_performance', () => {
  it('declares group admin, kind read and cost 1', () => {
    expect([getSearchPerformance.group, getSearchPerformance.kind, getSearchPerformance.cost]).toEqual([
      'admin',
      'read',
      1,
    ]);
  });

  it('sends the default window and every section as variables, and reports the window', async () => {
    const { fake, ctx } = await setup();
    const r = await run(getSearchPerformance, ctx, {});
    const req = fake.admin.requests[0];
    expect(req?.variables).toEqual({
      types: ['SUMMARY', 'POPULAR_RESULTS', 'ZERO_RESULTS', 'UNIQUE_SEARCHES'],
      start: '2026-11-20',
      end: '2026-12-20',
    });
    expect(req?.query).not.toContain('2026-');
    expect(r.structured['window']).toEqual({ from: '2026-11-20', to: '2026-12-20', days: 30 });
    expect(r.structured['summary']).toMatchObject({ uniqueSearches: 1200, clickThruRate: 0.42 });
    expect(r.text.split('\n')[0]).toContain('2026-11-20 to 2026-12-20');
    expect(r.text).toMatch(/no currency is assumed/);
    expect(ctx.budget.used).toBeLessThanOrEqual(getSearchPerformance.cost);
  });

  it('asks only for the chosen sections', async () => {
    const { fake, ctx } = await setup();
    const r = await run(getSearchPerformance, ctx, {
      sections: ['zero_results', 'summary'],
      from: '2026-12-01',
      to: '2026-12-08',
    });
    expect(fake.admin.requests[0]?.variables).toEqual({
      types: ['SUMMARY', 'ZERO_RESULTS'],
      start: '2026-12-01',
      end: '2026-12-08',
    });
    expect(r.structured).toHaveProperty('zeroResults');
    expect(r.structured).not.toHaveProperty('popularResults');
    expect(r.structured).not.toHaveProperty('uniqueSearches');
  });

  it('sorts by count or impressions and truncates to limit, saying how many there were', async () => {
    const { fake, ctx } = await setup();
    fake.admin.setAnswer('analytics', {
      summary: null,
      popularResults: [
        { topSku: 'A', productName: 'a', imageUrl: null, impressions: 5, revenue: 1 },
        { topSku: 'B', productName: 'b', imageUrl: null, impressions: 50, revenue: 2 },
        { topSku: 'C', productName: 'c', imageUrl: null, impressions: 20, revenue: 3 },
      ],
      zeroResults: [
        { searchQuery: 'x', count: 1 },
        { searchQuery: 'y', count: 9 },
        { searchQuery: 'z', count: 4 },
      ],
      uniqueSearchResults: [],
    });
    const r = await run(getSearchPerformance, ctx, { limit: 2 });
    expect((r.structured['popularResults'] as Array<{ topSku: string }>).map((x) => x.topSku)).toEqual([
      'B',
      'C',
    ]);
    expect((r.structured['zeroResults'] as Array<{ searchQuery: string }>).map((x) => x.searchQuery)).toEqual(
      ['y', 'z'],
    );
    expect(r.structured['zeroResultsTotal']).toBe(3);
    expect(r.text).toMatch(/zero_results has 3 row\(s\); the 2 with the highest/);
    expect(r.text).toMatch(/no summary/);
  });

  it('refuses bad windows before any request', async () => {
    const { fake, ctx } = await setup();
    const e = await failure(run(getSearchPerformance, ctx, { from: '2026-11-05', to: '2026-11-05' }));
    expect(e.code).toBe(ErrorCode.InputInvalid);
    expect(fake.admin.requests).toHaveLength(0);
    expect(() => getSearchPerformance.inputSchema.parse({ from: 'yesterday' })).toThrow();
  });

  it('refuses a scope without an admin credential', async () => {
    const { ctx } = await setup(undefined, [testScope()]);
    expect((await failure(run(getSearchPerformance, ctx, {}))).code).toBe(ErrorCode.InputInvalid);
  });

  it('maps field errors to LB_UPSTREAM_REJECTED', async () => {
    const { fake, ctx } = await setup();
    fake.admin.setAnswer('analytics', new AdminFieldError('Unknown environment'));
    expect((await failure(run(getSearchPerformance, ctx, {}))).code).toBe(ErrorCode.UpstreamRejected);
  });
});
