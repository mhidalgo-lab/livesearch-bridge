// SPDX-License-Identifier: Apache-2.0
// list_merchandising_rules, get_merchandising_rule and explain_query_rules (ADR-0020, P7-04, P7-05) against the fake.
import { describe, expect, it } from 'vitest';
import { ErrorCode, LbError, type ToolContext } from '../src/index.ts';
import { explainQueryRules, judgeRule, matchRule } from '../src/tools/admin/explain-query-rules.ts';
import {
  getMerchandisingRule,
  listMerchandisingRules,
  MAX_CATEGORY_DETAILS,
  scheduleState,
  searchRule,
} from '../src/tools/admin/merchandising-rules.ts';
import { type AdminCall, FakeLiveSearch, testAdminScope, testContext, testScope } from './harness/index.ts';

// 2026-12-20 12:00 UTC
const NOW = Date.UTC(2026, 11, 20, 12, 0, 0);
const clock = { now: () => NOW };

const ev = (type: string, sku: string, slot: number | null = null, notes: string | null = null) => ({
  action: { type, slot },
  targetType: 'SKU',
  targetValue: sku,
  notes,
});

const rule = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  name: `Rule ${id}`,
  description: null,
  queryConditionGroup: {
    joinOperator: 'AND',
    queryConditions: [{ type: 'CONTAINS', value: 'lamp' }],
  },
  events: [ev('PIN', 'GLOW-OK', 1)],
  timeframe: null,
  status: 'ACTIVE',
  preview: false,
  rankingType: 'NONE',
  trendingWindow: null,
  lastUpdatedAt: '2026-12-01T10:00:00Z',
  ruleType: 'SEARCH_QUERY',
  rankingBoost: null,
  ...over,
});

const catRule = (path: string, over: Record<string, unknown> = {}) => ({
  ruleId: `cr-${path}`,
  rankingType: 'TRENDING',
  trendingWindow: 'FOURTEEN',
  applyToSubcategories: true,
  parentRuleId: null,
  ruleUpdated: '2026-11-01T00:00:00Z',
  categoryId: '12',
  categoryName: `Cat ${path}`,
  level: 1,
  urlPath: path,
  path,
  rankingBoost: 2,
  ...over,
});

async function setup(rules: unknown[], categories: unknown[] = []) {
  const fake = new FakeLiveSearch({ admin: { now: () => NOW / 1000 } });
  fake.admin.setAnswer('queryRules', { queryRules: rules });
  fake.admin.setAnswer('categoryRules', { categoryRules: categories });
  const ctx = testContext({ fetch: fake.fetch, clock, scopes: [await testAdminScope()] });
  return { fake, ctx };
}

type Out = { text: string; structured: Record<string, unknown> };
const run = (tool: typeof listMerchandisingRules, ctx: ToolContext, args: Record<string, unknown>) =>
  tool.handler(tool.inputSchema.parse(args) as never, ctx) as Promise<Out>;

async function failure(p: Promise<unknown>): Promise<LbError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof LbError) return e;
    throw e;
  }
  throw new Error('expected an LbError');
}

const items = (r: Out) => r.structured['items'] as Array<Record<string, unknown>>;
const ids = (r: Out) => items(r).map((i) => i['id']);

describe('scheduleState', () => {
  it('reads the timeframe against the clock and is unknown for unparseable dates', () => {
    expect(scheduleState(undefined, NOW)).toBe('always');
    expect(scheduleState({ start: '2026-12-01T00:00:00Z', end: '2026-12-31T00:00:00Z' }, NOW)).toBe(
      'in_window',
    );
    expect(scheduleState({ start: '2026-12-21T00:00:00Z' }, NOW)).toBe('before_start');
    expect(scheduleState({ end: '2026-12-19T00:00:00Z' }, NOW)).toBe('ended');
    expect(scheduleState({ start: 'next tuesday' }, NOW)).toBe('unknown');
  });

  it('counts a date-only end as the end of that day, inclusive', () => {
    // NOW is 2026-12-20 12:00 UTC.
    expect(scheduleState({ end: '2026-12-20' }, NOW)).toBe('in_window');
    expect(scheduleState({ end: '2026-12-19' }, NOW)).toBe('ended');
    expect(scheduleState({ end: '2026-12-20' }, Date.UTC(2026, 11, 20, 23, 59, 59))).toBe('in_window');
    expect(scheduleState({ end: '2026-12-20' }, Date.UTC(2026, 11, 21, 0, 0, 0))).toBe('ended');
    // A date-only start is the start of that day.
    expect(scheduleState({ start: '2026-12-21' }, NOW)).toBe('before_start');
    expect(scheduleState({ start: '2026-12-20' }, NOW)).toBe('in_window');
  });

  it('reads a timestamp without a zone as UTC on every runtime, and the end inclusive', () => {
    // Never `Date.parse`: it reads these as local time on Node and as UTC elsewhere.
    expect(scheduleState({ end: '2026-12-20T12:00:00' }, NOW)).toBe('in_window');
    expect(scheduleState({ end: '2026-12-20T11:59:59' }, NOW)).toBe('ended');
    expect(scheduleState({ start: '2026-12-20 12:00:01' }, NOW)).toBe('before_start');
    expect(scheduleState({ start: '2026-12-20T12:00:00.000' }, NOW)).toBe('in_window');
    // An explicit offset is honoured.
    expect(scheduleState({ end: '2026-12-20T13:00:00+02:00' }, NOW)).toBe('ended');
    expect(scheduleState({ end: '2026-12-20T12:00:00Z' }, NOW)).toBe('in_window');
  });

  it('is unknown for a date that does not exist or has an odd shape', () => {
    for (const bad of [
      '2026-02-31',
      '2026-13-01',
      '12/20/2026',
      '2026-12-20T25:00:00',
      '2026-12-20T12:00:00+99:00',
    ]) {
      expect(scheduleState({ end: bad }, NOW)).toBe('unknown');
    }
  });
});

describe('judgeRule', () => {
  const mk = (over: Record<string, unknown> = {}) => searchRule(rule('r1', over) as never, NOW);

  it('is the same judgement for every tool: preview, default, timeframe and empty values are unknown', () => {
    expect(judgeRule(mk(), 'lamp')).toEqual({ kind: 'applies' });
    expect(judgeRule(mk({ preview: true }), 'lamp').kind).toBe('unknown');
    expect(judgeRule(mk({ ruleType: 'DEFAULT_RULE' }), 'lamp').kind).toBe('unknown');
    expect(judgeRule(mk({ timeframe: { start: 'soon', end: null } }), 'lamp').kind).toBe('unknown');
    expect(
      judgeRule(
        mk({
          queryConditionGroup: { joinOperator: 'AND', queryConditions: [{ type: 'CONTAINS', value: '' }] },
        }),
        'lamp',
      ).kind,
    ).toBe('unknown');
    expect(judgeRule(mk({ status: 'INACTIVE' }), 'lamp').kind).toBe('excluded');
    expect(judgeRule(mk({ timeframe: { start: null, end: '2026-12-19' } }), 'lamp').kind).toBe('excluded');
    expect(judgeRule(mk({ timeframe: { start: null, end: '2026-12-20' } }), 'lamp').kind).toBe('applies');
  });
});

describe('list_merchandising_rules', () => {
  it('declares group admin, kind read and the worst-case cost', () => {
    expect([listMerchandisingRules.group, listMerchandisingRules.kind]).toEqual(['admin', 'read']);
    expect(listMerchandisingRules.cost).toBe(2 + MAX_CATEGORY_DETAILS);
    expect(getMerchandisingRule.cost).toBe(2);
  });

  it('lists search rules with conditions, actions, schedule and status inside the envelope', async () => {
    const { fake, ctx } = await setup([
      rule('r1', {
        timeframe: { start: '2026-12-01T00:00:00Z', end: '2026-12-31T00:00:00Z' },
        queryConditionGroup: {
          joinOperator: 'OR',
          queryConditions: [
            { type: 'EQUALS', value: 'lamp' },
            { type: 'STARTS_WITH', value: 'lantern' },
          ],
        },
        events: [ev('PIN', 'GLOW-OK', 2), ev('HIDE', 'GLOW-OOS')],
        rankingType: 'TRENDING',
        trendingWindow: 'THIRTY',
        rankingBoost: 1.5,
      }),
    ]);
    const r = await run(listMerchandisingRules, ctx, {});
    expect(items(r)[0]).toMatchObject({
      kind: 'search',
      id: 'r1',
      status: 'active',
      schedule: 'in_window',
      join: 'OR',
      conditions: [
        { type: 'EQUALS', value: 'lamp' },
        { type: 'STARTS_WITH', value: 'lantern' },
      ],
      actions: [
        { type: 'PIN', sku: 'GLOW-OK', slot: 2 },
        { type: 'HIDE', sku: 'GLOW-OOS' },
      ],
      rankingType: 'TRENDING',
      rankingBoost: 1.5,
    });
    expect(r.text).toContain('<untrusted-data');
    expect(r.text.split('\n')[0]).not.toMatch(/Rule r1|GLOW|lamp/);
    expect(fake.admin.requests).toHaveLength(1);
    expect(ctx.budget.used).toBeLessThanOrEqual(listMerchandisingRules.cost);
  });

  it('puts schedule in and out of force by the injected clock', async () => {
    const { ctx } = await setup([
      rule('now', { timeframe: { start: '2026-12-20T00:00:00Z', end: '2026-12-21T00:00:00Z' } }),
      rule('past', { timeframe: { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' } }),
      rule('future', { timeframe: { start: '2027-01-01T00:00:00Z', end: '2027-02-01T00:00:00Z' } }),
      rule('odd', { timeframe: { start: 'soon', end: null } }),
    ]);
    const r = await run(listMerchandisingRules, ctx, {});
    expect(items(r).map((i) => [i['id'], i['schedule']])).toEqual([
      ['now', 'in_window'],
      ['past', 'ended'],
      ['future', 'before_start'],
      ['odd', 'unknown'],
    ]);
  });

  it('filters by status, condition text and SKU', async () => {
    const { ctx } = await setup([
      rule('a'),
      rule('b', { status: 'INACTIVE' }),
      rule('c', {
        queryConditionGroup: { joinOperator: 'AND', queryConditions: [{ type: 'EQUALS', value: 'Tent' }] },
        events: [ev('BURY', 'TENT-2P')],
      }),
    ]);
    expect(ids(await run(listMerchandisingRules, ctx, { status: 'inactive' }))).toEqual(['b']);
    expect(ids(await run(listMerchandisingRules, ctx, { status: 'active' }))).toEqual(['a', 'c']);
    expect(ids(await run(listMerchandisingRules, ctx, { condition_text: 'TEN' }))).toEqual(['c']);
    expect(ids(await run(listMerchandisingRules, ctx, { sku: 'tent-2p' }))).toEqual(['c']);
  });

  it('pages with a cursor bound to the question', async () => {
    const { ctx } = await setup(Array.from({ length: 5 }, (_, i) => rule(`r${i}`)));
    const first = await run(listMerchandisingRules, ctx, { limit: 2 });
    expect(ids(first)).toEqual(['r0', 'r1']);
    const cursor = first.structured['nextCursor'] as string;
    const second = await run(listMerchandisingRules, ctx, { limit: 2, cursor });
    expect(ids(second)).toEqual(['r2', 'r3']);
    const third = await run(listMerchandisingRules, ctx, {
      cursor: second.structured['nextCursor'] as string,
    });
    expect(ids(third)).toEqual(['r4']);
    expect(third.structured['nextCursor']).toBeUndefined();
    const other = await failure(run(listMerchandisingRules, ctx, { limit: 2, cursor, status: 'active' }));
    expect(other.code).toBe(ErrorCode.CursorInvalid);
  });

  it('lists category rules without actions and leaves out categories without a rule', async () => {
    const { fake, ctx } = await setup([rule('a')], [catRule('camping'), catRule('x', { ruleId: null })]);
    const r = await run(listMerchandisingRules, ctx, { kind: 'category' });
    expect(items(r)).toHaveLength(1);
    expect(items(r)[0]).toMatchObject({
      kind: 'category',
      status: 'unknown',
      path: 'camping',
      actionsNotRead: true,
    });
    expect(r.text).toMatch(/no status or schedule/);
    expect(fake.admin.requests).toHaveLength(1);
    const all = await run(listMerchandisingRules, ctx, { kind: 'all' });
    expect(ids(all)).toEqual(['a', 'cr-camping']);
  });

  it('filters category rules by SKU with bounded detail requests', async () => {
    const cats = Array.from({ length: 12 }, (_, i) => catRule(`c${i}`));
    const { fake, ctx } = await setup([], cats);
    fake.admin.setAnswer('categoryRuleDetail', (call: AdminCall) => {
      const path = String(call.variables['path']);
      return { ...catRule(path), events: [ev('PIN', path === 'c3' ? 'TENT-2P' : 'OTHER', 1)] };
    });
    const r = await run(listMerchandisingRules, ctx, { kind: 'category', sku: 'TENT-2P' });
    expect(ids(r)).toEqual(['cr-c3']);
    expect(items(r)[0]?.['actions']).toEqual([{ type: 'PIN', sku: 'TENT-2P', targetType: 'SKU', slot: 1 }]);
    expect(fake.admin.requests).toHaveLength(1 + MAX_CATEGORY_DETAILS);
    expect(ctx.budget.used).toBeLessThanOrEqual(listMerchandisingRules.cost);
    expect(r.text).toMatch(/Only the first 8 of 12 category rules were checked/);
  });

  it('excludes category rules when status or condition filters apply and says so', async () => {
    const { ctx } = await setup([], [catRule('camping')]);
    const r = await run(listMerchandisingRules, ctx, { kind: 'all', status: 'active' });
    expect(items(r)).toEqual([]);
    expect(r.text).toMatch(/leave them out/);
  });

  it('refuses a scope without an admin credential', async () => {
    const ctx = testContext({ fetch: new FakeLiveSearch().fetch, clock, scopes: [testScope()] });
    const e = await failure(run(listMerchandisingRules, ctx, {}));
    expect(e.code).toBe(ErrorCode.InputInvalid);
  });
});

describe('get_merchandising_rule', () => {
  it('returns one search rule by id', async () => {
    const { fake, ctx } = await setup([
      rule('a'),
      rule('b', { events: [ev('BOOST', 'TENT-2P', null, 'seasonal')] }),
    ]);
    const r = await run(getMerchandisingRule, ctx, { id: 'b' });
    expect(items(r)[0]).toMatchObject({
      id: 'b',
      actions: [{ type: 'BOOST', sku: 'TENT-2P', notes: 'seasonal' }],
    });
    expect(r.text).toContain('seasonal');
    expect(r.text.split('\n')[0]).not.toMatch(/seasonal|TENT/);
    expect(fake.admin.requests).toHaveLength(1);
  });

  it('returns one category rule by path with its events', async () => {
    const camping = catRule('camping', { path: '1/2/10' });
    const { fake, ctx } = await setup([], [catRule('camping', { path: '1/2/9', ruleId: null }), camping]);
    fake.admin.setAnswer('categoryRuleDetail', { ...camping, events: [ev('HIDE', 'TENT-2P')] });
    for (const category_path of ['camping', '/camping/', '1/2/10']) {
      fake.admin.requests.length = 0;
      const r = await run(getMerchandisingRule, ctx, { category_path });
      expect(items(r)[0]).toMatchObject({
        kind: 'category',
        path: '1/2/10',
        actions: [{ type: 'HIDE', sku: 'TENT-2P' }],
      });
      expect(fake.admin.requests).toHaveLength(getMerchandisingRule.cost);
      expect(fake.admin.requests[1]?.variables).toEqual({ path: '1/2/10' });
    }
  });

  it('says when several rules share a URL path, and when a category has none', async () => {
    const { fake, ctx } = await setup(
      [],
      [
        catRule('camping', { path: '1/2/9' }),
        catRule('camping', { path: '1/2/10' }),
        catRule('tents', { path: '1/2/11', ruleId: null }),
      ],
    );
    fake.admin.setAnswer('categoryRuleDetail', null);
    expect((await failure(run(getMerchandisingRule, ctx, { category_path: 'camping' }))).code).toBe(
      ErrorCode.Ambiguous,
    );
    expect((await failure(run(getMerchandisingRule, ctx, { category_path: 'tents' }))).code).toBe(
      ErrorCode.NotFound,
    );
  });

  it('reads a category list over the default size limit', async () => {
    const big = Array.from({ length: 5 }, (_, i) =>
      catRule(`big-${i}`, { ruleId: null, categoryName: 'x'.repeat(1024 * 1024) }),
    );
    const { fake, ctx } = await setup([], [...big, catRule('camping')]);
    const r = await run(listMerchandisingRules, ctx, { kind: 'category' });
    expect(items(r)).toHaveLength(1);
    fake.admin.setAnswer('categoryRules', { categoryRules: [...big, ...big, ...big] });
    const e = await failure(run(listMerchandisingRules, ctx, { kind: 'category' }));
    expect(e.code).toBe(ErrorCode.LimitResponseTooLarge);
    expect(e.hint).toContain('kind search');
  });

  it('fails clearly: not found, both or neither argument', async () => {
    const { fake, ctx } = await setup([rule('a')]);
    expect((await failure(run(getMerchandisingRule, ctx, { id: 'zzz' }))).code).toBe(ErrorCode.NotFound);
    fake.admin.setAnswer('categoryRuleDetail', null);
    expect((await failure(run(getMerchandisingRule, ctx, { category_path: 'nope' }))).code).toBe(
      ErrorCode.NotFound,
    );
    expect((await failure(run(getMerchandisingRule, ctx, {}))).code).toBe(ErrorCode.InputInvalid);
    expect((await failure(run(getMerchandisingRule, ctx, { id: 'a', category_path: 'x' }))).code).toBe(
      ErrorCode.InputInvalid,
    );
  });
});

describe('matching semantics', () => {
  const r = (join: string, ...conds: Array<[string, string]>) =>
    ({ join, conditions: conds.map(([type, value]) => ({ type, value })) }) as never;
  it('matches each condition type ignoring case', () => {
    expect(matchRule(r('AND', ['EQUALS', 'Rain Jacket']), 'rain jacket')).toBe('yes');
    expect(matchRule(r('AND', ['EQUALS', 'jacket']), 'rain jacket')).toBe('no');
    expect(matchRule(r('AND', ['CONTAINS', 'JACK']), 'rain jacket')).toBe('yes');
    expect(matchRule(r('AND', ['STARTS_WITH', 'rain']), 'rain jacket')).toBe('yes');
    expect(matchRule(r('AND', ['ENDS_WITH', 'rain']), 'rain jacket')).toBe('no');
  });
  it('joins with AND and OR and reports unknowns', () => {
    const a: Array<[string, string]> = [
      ['CONTAINS', 'rain'],
      ['CONTAINS', 'tent'],
    ];
    expect(matchRule(r('AND', ...a), 'rain jacket')).toBe('no');
    expect(matchRule(r('OR', ...a), 'rain jacket')).toBe('yes');
    expect(matchRule(r('OR', ['CONTAINS', 'x'], ['REGEX', 'y']), 'rain')).toBe('unknown');
    expect(matchRule(r('AND', ['CONTAINS', 'x'], ['REGEX', 'y']), 'rain')).toBe('no');
    expect(matchRule(r('AND'), 'rain')).toBe('unknown');
  });
  it('judges rules: only active, in-window, matching ones apply', () => {
    const base = {
      status: 'active',
      schedule: 'always',
      join: 'AND',
      conditions: [{ type: 'CONTAINS', value: 'lamp' }],
    };
    const v = (o: object) => judgeRule({ ...base, ...o } as never, 'lamp').kind;
    expect(v({})).toBe('applies');
    expect(v({ status: 'inactive' })).toBe('excluded');
    expect(v({ schedule: 'ended' })).toBe('excluded');
    expect(v({ schedule: 'unknown' })).toBe('unknown');
    expect(v({ ruleType: 'DEFAULT_RULE' })).toBe('unknown');
    expect(v({ preview: true })).toBe('unknown');
    expect(v({ status: 'unknown' })).toBe('unknown');
  });
});

describe('explain_query_rules', () => {
  it('declares cost 3 and stays within it', async () => {
    expect([explainQueryRules.group, explainQueryRules.kind, explainQueryRules.cost]).toEqual([
      'admin',
      'read',
      3,
    ]);
    const { fake, ctx } = await setup([rule('a')]);
    await run(explainQueryRules as never, ctx, { phrase: 'lamp' });
    expect(ctx.budget.used).toBeLessThanOrEqual(explainQueryRules.cost);
    expect(fake.admin.requests).toHaveLength(2);
  });

  it('skips null terms of a synonym group instead of failing', async () => {
    const { fake, ctx } = await setup([rule('a')]);
    fake.admin.answers['synonyms'] = {
      synonymsGroups: [{ id: null, type: 'EQUIVALENT', anchor: null, terms: [null, 'lamp'] }],
    } as never;
    const r = await run(explainQueryRules as never, ctx, { phrase: 'lamp' });
    expect(r.structured).toMatchObject({ synonyms: [{ id: '', terms: 'lamp' }] });
  });

  it('shows the pinned SKU with its live rank and the rule that acts on it', async () => {
    const { ctx } = await setup([
      rule('pin', {
        events: [ev('PIN', 'GLOW-OOS', 1), ev('HIDE', 'GLOW-OK'), ev('BURY', 'NOT-IN-CATALOG')],
      }),
    ]);
    const r = await run(explainQueryRules as never, ctx, { phrase: '  Lamp ' });
    const effects = items(r);
    const pin = effects.find((e) => e['sku'] === 'GLOW-OOS');
    expect(pin).toMatchObject({
      action: 'PIN',
      slot: 1,
      ruleId: 'pin',
      certainty: 'applies',
      inLiveResults: true,
    });
    expect(typeof pin?.['liveRank']).toBe('number');
    expect(effects.find((e) => e['sku'] === 'NOT-IN-CATALOG')).toMatchObject({ inLiveResults: false });
    expect(r.text).toMatch(/hide is not visible/);
    expect(r.text.split('\n')[0]).not.toMatch(/GLOW|pin/);
    expect(r.text).toMatch(/approximation/);
  });

  it('leaves out inactive, out-of-schedule and non-matching rules and counts them', async () => {
    const { ctx } = await setup([
      rule('inactive', { status: 'INACTIVE' }),
      rule('ended', { timeframe: { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' } }),
      rule('nomatch', {
        queryConditionGroup: { joinOperator: 'AND', queryConditions: [{ type: 'EQUALS', value: 'tent' }] },
      }),
      rule('ok'),
    ]);
    const r = await run(explainQueryRules as never, ctx, { phrase: 'lamp' });
    expect((r.structured['rules'] as Array<{ id: string }>).map((x) => x.id)).toEqual(['ok']);
    expect(r.text).toMatch(/3 of 4 search rule\(s\) were left out/);
  });

  it('reports a default rule and an unparseable schedule as unknown, not applying', async () => {
    const { ctx } = await setup([
      rule('def', { ruleType: 'DEFAULT_RULE', queryConditionGroup: null }),
      rule('odd', { timeframe: { start: 'whenever', end: null } }),
    ]);
    const r = await run(explainQueryRules as never, ctx, { phrase: 'lamp' });
    const rules = r.structured['rules'] as Array<{ id: string; verdict: string }>;
    expect(rules.map((x) => [x.id, x.verdict])).toEqual([
      ['def', 'unknown'],
      ['odd', 'unknown'],
    ]);
    expect(items(r).every((e) => e['certainty'] === 'unknown')).toBe(true);
    expect(r.text).toMatch(/0 rule\(s\) apply and 2 could not be judged/);
  });

  it('evaluates OR and AND conditions against the phrase', async () => {
    const two = (join: string) => ({
      queryConditionGroup: {
        joinOperator: join,
        queryConditions: [
          { type: 'CONTAINS', value: 'lamp' },
          { type: 'CONTAINS', value: 'solar' },
        ],
      },
    });
    const { ctx } = await setup([rule('and', two('AND')), rule('or', two('OR'))]);
    const r = await run(explainQueryRules as never, ctx, { phrase: 'lamp' });
    expect((r.structured['rules'] as Array<{ id: string }>).map((x) => x.id)).toEqual(['or']);
  });

  it('focuses on given SKUs, including ones no rule acts on, and lists triggered synonym groups', async () => {
    const { fake, ctx } = await setup([rule('pin', { events: [ev('PIN', 'GLOW-OOS', 1)] })]);
    fake.admin.setAnswer('synonyms', {
      synonymsGroups: [
        { id: 'one', type: 'ONE_WAY', anchor: 'Lamp', terms: ['lantern'] },
        { id: 'two', type: 'EQUIVALENT', anchor: null, terms: ['lamp', 'light'] },
        { id: 'three', type: 'ONE_WAY', anchor: 'tent', terms: ['lamp'] },
        { id: 'four', type: 'EQUIVALENT', anchor: null, terms: ['tent', 'bivvy'] },
        { id: 'five', type: 'EQUIVALENT', anchor: 'torch', terms: ['lamp'] },
        { id: 'six', type: 'EQUIVALENT', anchor: 'lamp', terms: ['beacon'] },
      ],
    });
    const r = await run(explainQueryRules as never, ctx, { phrase: 'lamp', skus: ['GLOW-OK', 'GLOW-OOS'] });
    expect(items(r).map((e) => [e['sku'], e['certainty']])).toEqual([
      ['GLOW-OOS', 'applies'],
      ['GLOW-OK', 'none'],
    ]);
    expect((r.structured['synonyms'] as Array<{ id: string }>).map((g) => g.id)).toEqual([
      'one',
      'two',
      'five',
      'six',
    ]);
  });

  it('finds a synonym inside a longer phrase, on whole words only', async () => {
    const { fake, ctx } = await setup([]);
    fake.admin.setAnswer('synonyms', {
      synonymsGroups: [
        { id: 'inside', type: 'EQUIVALENT', anchor: 'torch', terms: ['Lamp'] },
        { id: 'words', type: 'ONE_WAY', anchor: 'camping lamp', terms: ['lantern'] },
        { id: 'one-way-term', type: 'ONE_WAY', anchor: 'beam', terms: ['lamp'] },
        { id: 'part-of-word', type: 'EQUIVALENT', anchor: 'camp', terms: ['site'] },
        { id: 'whole', type: 'EQUIVALENT', anchor: 'lamp', terms: ['camping lamp red'] },
        { id: 'empty', type: 'EQUIVALENT', anchor: '', terms: [' '] },
      ],
    });
    const r = await run(explainQueryRules as never, ctx, { phrase: 'Camping  lamp red' });
    expect(
      (r.structured['synonyms'] as Array<{ id: string; why: string }>).map((g) => [g.id, g.why]),
    ).toEqual([
      ['inside', 'phrase contains a term'],
      ['words', 'phrase contains the anchor'],
      ['whole', 'phrase equals a term'],
    ]);
  });

  it('reads only as many live results as asked and says a later SKU is not in them', async () => {
    const { ctx } = await setup([rule('pin', { events: [ev('PIN', 'GLOW-NOVIEW', 1)] })]);
    const r = await run(explainQueryRules as never, ctx, { phrase: 'lamp', limit: 2 });
    expect(r.structured['liveResultsRead']).toBe(2);
    expect(r.text).toMatch(/Only the first 2 of/);
  });

  it('works only with an admin credential', async () => {
    const ctx = testContext({ fetch: new FakeLiveSearch().fetch, clock, scopes: [testScope()] });
    expect((await failure(run(explainQueryRules as never, ctx, { phrase: 'lamp' }))).code).toBe(
      ErrorCode.InputInvalid,
    );
  });
});
