// SPDX-License-Identifier: Apache-2.0
// The merchandising rule write tools (P8-07), end to end through a real MCP client and the writable fake.
import { describe, expect, it } from 'vitest';
import { CORE_TOOLS, ErrorCode } from '../src/index.ts';
import { FakeLiveSearch, testAdminScope, testWriteHost } from './harness/index.ts';
import { connect } from './helpers.ts';

type Item = Record<string, unknown>;

const FUTURE = '2099-03-01';
const LATER = '2099-04-01';

async function setup(approve = true) {
  const fake = new FakeLiveSearch({ admin: { writable: true } });
  const writes = testWriteHost();
  const seen: string[] = [];
  const t = await connect(fake, {
    scopes: [await testAdminScope({}, { writes: true })],
    writes,
    onApproval: (m) => {
      seen.push(m);
      return { action: 'accept', content: { approve } };
    },
  });
  const rules = () => (fake.admin.answers['queryRules'] as { queryRules: Item[] }).queryRules;
  const rule = (id: string) => rules().find((r) => r['id'] === id) as Item;
  const categories = () => (fake.admin.answers['categoryRules'] as { categoryRules: Item[] }).categoryRules;
  const category = (path: string) => categories().find((c) => c['urlPath'] === path) as Item;
  const sent = () => fake.admin.mutations.map((m) => m.variables);
  /** Upstream requests one call made: admin and storefront. */
  const call = async (name: string, args: Item) => {
    const count = () => fake.requests.length + fake.admin.requests.length;
    const start = count();
    const r = await t.call(name, args);
    const cost = CORE_TOOLS.find((x) => x.name === name)?.cost as number;
    expect(count() - start, `${name} cost`).toBeLessThanOrEqual(cost);
    return r;
  };
  const changeRows = () => [...writes.store.rows.values()];
  return { fake, call, seen, rules, rule, category, sent, changeRows };
}

const NEW = {
  name: 'Lamps first',
  conditions: [{ type: 'contains', value: 'lamp' }],
  actions: [{ type: 'pin', sku: 'GLOW-OOS', position: 1 }],
};
const sentRules = (v: Record<string, unknown>) => v['items'] as Item[];
const idOf = (r: { structured: Item | undefined }) => String(r.structured?.['change_id']);

describe('create_search_rule', () => {
  it('saves a disabled rule, sends every other rule as it was and previews today', async () => {
    const s = await setup();
    const before = structuredClone(s.rules());
    const r = await s.call('create_search_rule', { ...NEW, description: 'For testing', match: 'any' });
    expect(r.structured?.['status']).toBe('applied');
    expect(s.changeRows()[0]?.live).toBe(false);
    const items = sentRules(s.sent()[0] as Item);
    expect(items).toHaveLength(before.length + 1);
    expect(items[2]).toEqual({
      id: expect.any(String),
      name: 'Lamps first',
      description: 'For testing',
      queryConditionGroup: { joinOperator: 'OR', queryConditions: [{ type: 'CONTAINS', value: 'lamp' }] },
      events: [{ action: { type: 'PIN', slot: 1 }, targetType: 'SKU', targetValue: 'GLOW-OOS' }],
      status: 'INACTIVE',
      preview: false,
      rankingType: 'NONE',
      ruleType: 'SEARCH_QUERY',
    });
    expect(items[0]?.['events']).toEqual([
      { action: { type: 'BOOST', slot: 1 }, targetType: 'SKU', targetValue: 'GLOW-OK' },
    ]);
    expect(items.slice(0, 2).map((i) => [i['id'], i['name'], i['status']])).toEqual(
      before.map((i) => [i['id'], i['name'], i['status']]),
    );
    expect(r.text).toContain('live results today');
    expect(r.text).toContain('pin at position 1');
    expect(s.changeRows()[0]?.preview?.rows).toContainEqual(
      expect.objectContaining({ search: 'lamp', sku: 'GLOW-OOS', effect: 'pin at position 1' }),
    );
  });

  it('lists a SKU that is not among the first results, and searches at most two phrases', async () => {
    const s = await setup();
    const r = await s.call('create_search_rule', {
      ...NEW,
      conditions: ['lamp', 'tent', 'mug'].map((value) => ({ type: 'equals', value })),
      actions: [{ type: 'hide', sku: 'NOWHERE-1' }],
      dry_run: true,
    });
    expect(s.fake.requests.map((q) => q.variables['phrase'])).toEqual(['lamp', 'tent']);
    expect(r.text.match(/\| not in the first 20 \| NOWHERE-1 \| hide \|/g)).toHaveLength(2);
    expect(r.text).toContain('Only the first 2 condition values were searched.');
  });

  it('scheduled: enabled with a future start, live by itself, and says when', async () => {
    const s = await setup();
    const r = await s.call('create_search_rule', { ...NEW, from: FUTURE, to: LATER, scheduled: true });
    expect(s.changeRows()[0]?.live).toBe(true);
    const made = sentRules(s.sent()[0] as Item)[2] as Item;
    expect(made['status']).toBe('ACTIVE');
    expect(made['timeframe']).toEqual({
      start: '2099-03-01T00:00:00.000Z',
      end: '2099-04-01T23:59:59.999Z',
    });
    expect(s.seen[0]).toContain('goes live by itself at 2099-03-01T00:00:00.000Z');
    expect(s.seen[0]).toContain('LIVE: ');
  });

  it('undo of an enabled create is refused: only a disabled rule is ever deleted', async () => {
    const s = await setup();
    const made = await s.call('create_search_rule', { ...NEW, from: FUTURE, to: LATER, scheduled: true });
    const r = await s.call('undo_change', { id: idOf(made) });
    expect(r.text).toContain(ErrorCode.WriteRefused);
    expect(s.sent()).toHaveLength(1);
  });

  it('the person approving sees the live results too, or that they do not fit', async () => {
    const s = await setup();
    await s.call('create_search_rule', NEW);
    expect(s.seen[0]).toContain('live results today:');
    expect(s.seen[0]).toMatch(/sku "GLOW-OOS", effect "/);
    const many = Array.from({ length: 45 }, (_, i) => ({ type: 'boost', sku: `${'S'.repeat(48)}${i}` }));
    await s.call('create_search_rule', { ...NEW, actions: many });
    expect(s.seen[1]).toContain('too long to show here');
    expect(s.seen[1]).toContain(`${'S'.repeat(48)}44`);
  });

  it('a window without scheduled stays disabled', async () => {
    const s = await setup();
    await s.call('create_search_rule', { ...NEW, from: FUTURE, to: LATER });
    expect(sentRules(s.sent()[0] as Item)[2]?.['status']).toBe('INACTIVE');
  });

  it.each([
    ['only from', { from: FUTURE }],
    ['end before start', { from: LATER, to: FUTURE }],
    ['not a date', { from: 'soon', to: LATER }],
    ['already over', { from: '2000-01-01', to: '2000-02-01' }],
    ['scheduled without dates', { scheduled: true }],
    ['scheduled in the past', { scheduled: true, from: '2000-01-01', to: LATER }],
    [
      'a SKU twice',
      {
        actions: [
          { type: 'hide', sku: 'A' },
          { type: 'bury', sku: 'a' },
        ],
      },
    ],
    ['a pin position twice', { actions: ['A', 'B'].map((sku) => ({ type: 'pin', sku, position: 1 })) }],
    ['a pin without a position', { actions: [{ type: 'pin', sku: 'A' }] }],
    ['a position without a pin', { actions: [{ type: 'hide', sku: 'A', position: 2 }] }],
    ['a hidden character', { name: 'Lamps\u202Efirst' }],
    ['no actions', { actions: [] }],
  ])('refuses %s', async (_n, over) => {
    const s = await setup();
    const r = await s.call('create_search_rule', { ...NEW, ...over });
    expect(r.isError).toBe(true);
    expect([s.changeRows().length, s.sent().length]).toEqual([0, 0]);
  });

  it('proposes even when the preview search fails, and says it is missing', async () => {
    const s = await setup();
    const real = s.fake.fetch;
    const failing: typeof real = async (url, init) =>
      url.includes('search-admin') ? real(url, init) : new Response('no', { status: 400 });
    const t = await connect({ fetch: failing } as FakeLiveSearch, {
      scopes: [await testAdminScope({}, { writes: true })],
      writes: testWriteHost(),
    });
    const r = await t.call('create_search_rule', { ...NEW, dry_run: true });
    expect(r.structured?.['status']).toBe('dry_run');
    expect(r.text).toContain('The preview of live results is missing');
  });

  it('refuses every search rule write while there is a default rule the list does not show', async () => {
    const s = await setup();
    s.fake.admin.setAnswer('defaultQueryRule', { defaultQueryRule: { id: 'hidden' } });
    for (const [tool, args] of [
      ['create_search_rule', NEW],
      ['update_search_rule', { id: 'rule-1', name: 'x' }],
      ['set_search_rule_status', { id: 'rule-1', status: 'inactive' }],
      ['delete_search_rule', { id: 'rule-2' }],
    ] as const)
      expect((await s.call(tool, args)).text).toContain(ErrorCode.WriteRefused);
    expect(s.sent()).toHaveLength(0);
  });
});

describe('update_search_rule', () => {
  it('changes only what is given and keeps notes, ranking and the other rules', async () => {
    const s = await setup();
    Object.assign(s.rule('rule-1'), {
      rankingType: 'MOST_VIEWED',
      rankingBoost: 7,
      events: [
        { action: { type: 'BOOST', slot: -1 }, targetType: 'SKU', targetValue: 'GLOW-OK', notes: 'n' },
      ],
    });
    const other = structuredClone(s.rule('rule-2'));
    const r = await s.call('update_search_rule', {
      id: 'rule-1',
      actions: [
        { type: 'pin', sku: 'glow-ok', position: 2 },
        { type: 'bury', sku: 'GLOW-OOS' },
      ],
    });
    expect(r.structured?.['status']).toBe('applied');
    expect(s.changeRows()[0]?.live).toBe(true);
    const [first, second] = sentRules(s.sent()[0] as Item);
    expect(first).toEqual({
      id: 'rule-1',
      name: 'Boost lanterns',
      description: 'Lanterns first for lighting searches',
      status: 'ACTIVE',
      ruleType: 'SEARCH_QUERY',
      rankingType: 'MOST_VIEWED',
      rankingBoost: 7,
      preview: false,
      // The fake answers whole objects; the service returns only the selected fields, so it never sends this.
      lastUpdatedAt: expect.any(String),
      queryConditionGroup: { joinOperator: 'AND', queryConditions: [{ type: 'CONTAINS', value: 'lamp' }] },
      events: [
        { action: { type: 'PIN', slot: 2 }, targetType: 'SKU', targetValue: 'GLOW-OK', notes: 'n' },
        { action: { type: 'BURY' }, targetType: 'SKU', targetValue: 'GLOW-OOS' },
      ],
    });
    expect(second?.['name']).toBe(other['name']);
    expect(r.text).toContain('pin at position 2 (was: boost)');
  });

  it('removes actions, changes the match alone and sets and clears a schedule', async () => {
    const s = await setup();
    await s.call('update_search_rule', { id: 'rule-1', match: 'any', from: FUTURE, to: LATER });
    expect(s.rule('rule-1')['queryConditionGroup']).toEqual({
      joinOperator: 'OR',
      queryConditions: [{ type: 'CONTAINS', value: 'lamp' }],
    });
    expect(s.seen[0]).toContain('stops applying until it does');
    await s.call('update_search_rule', {
      id: 'rule-1',
      clear_schedule: true,
      actions: [{ type: 'hide', sku: 'TENT-2P' }],
      remove_skus: ['GLOW-OK'],
    });
    const sent = sentRules(s.sent()[1] as Item)[0] as Item;
    expect(sent).not.toHaveProperty('timeframe');
    expect((sent['events'] as Item[]).map((e) => e['targetValue'])).toEqual(['TENT-2P']);
  });

  it('refuses an unknown id, a SKU it does not act on, a default rule and an empty rule', async () => {
    const s = await setup();
    const run = async (args: Item) => (await s.call('update_search_rule', args)).text;
    expect(await run({ id: 'nope', name: 'x' })).toContain(ErrorCode.NotFound);
    expect(await run({ id: 'rule-1', remove_skus: ['TENT-2P'] })).toContain(ErrorCode.InputInvalid);
    expect(await run({ id: 'rule-1', remove_skus: ['GLOW-OK'] })).toContain('does nothing');
    s.rule('rule-1')['ruleType'] = 'DEFAULT_RULE';
    expect(await run({ id: 'rule-1', name: 'x' })).toContain(ErrorCode.WriteRefused);
    expect(s.sent()).toHaveLength(0);
  });
});

describe('set_search_rule_status and delete_search_rule', () => {
  it('disable, delete, and undo both, back to where it started', async () => {
    const s = await setup();
    const original = structuredClone(s.rule('rule-1'));
    const active = await s.call('delete_search_rule', { id: 'rule-1' });
    expect(active.text).toContain(ErrorCode.WriteRefused);
    expect(active.text).toContain('set_search_rule_status');

    const off = await s.call('set_search_rule_status', { id: 'rule-1', status: 'inactive' });
    expect(s.changeRows()[0]?.live).toBe(true);
    expect(off.text).toContain('no longer: boost');
    expect(s.rule('rule-1')['status']).toBe('INACTIVE');

    const gone = await s.call('delete_search_rule', { id: 'rule-1' });
    expect(gone.structured?.['status']).toBe('applied');
    expect(sentRules(s.sent()[1] as Item).map((r) => r['id'])).toEqual(['rule-2']);

    expect((await s.call('undo_change', { id: idOf(gone) })).structured?.['status']).toBe('applied');
    expect((await s.call('undo_change', { id: idOf(off) })).structured?.['status']).toBe('applied');
    expect(s.rule('rule-1')['status']).toBe('ACTIVE');
    expect(s.rule('rule-1')['events']).toEqual([
      { action: { type: 'BOOST', slot: 1 }, targetType: 'SKU', targetValue: 'GLOW-OK', notes: '' },
    ]);
    expect(s.rule('rule-1')['name']).toBe(original['name']);
  });

  it('enables, says so when already enabled, and undoes a create', async () => {
    const s = await setup();
    const made = await s.call('create_search_rule', NEW);
    const id = String(sentRules(s.sent()[0] as Item)[2]?.['id']);
    const on = await s.call('set_search_rule_status', { id, status: 'active' });
    expect(s.changeRows()[1]?.live).toBe(true);
    // Enabling changes one word, so the prompt also says what the rule does and which one it is.
    expect(s.seen[1]).toContain('unchanged:');
    expect(s.seen[1]).toContain('actions: pin "GLOW-OOS" at position 1');
    expect(s.seen[1]).toContain(`(id "${id}")`);
    expect(s.rule(id)['status']).toBe('ACTIVE');
    const again = await s.call('set_search_rule_status', { id, status: 'active' });
    expect(again.structured?.['status']).toBe('no_change');
    await s.call('undo_change', { id: idOf(on) });
    expect(s.rule(id)['status']).toBe('INACTIVE');
    await s.call('undo_change', { id: idOf(made) });
    expect(s.rules().map((r) => r['id'])).toEqual(['rule-1', 'rule-2']);
  });

  it('warns when the schedule of an enabled rule is over', async () => {
    const s = await setup();
    s.rule('rule-2')['timeframe'] = { start: '2000-01-01', end: '2000-02-01' };
    const r = await s.call('set_search_rule_status', { id: 'rule-2', status: 'active', dry_run: true });
    expect(r.text).toContain('Its schedule is over');
  });

  it('does not send an empty schedule back', async () => {
    const s = await setup();
    s.rule('rule-1')['timeframe'] = { start: null, end: null };
    await s.call('set_search_rule_status', { id: 'rule-2', status: 'active' });
    expect(sentRules(s.sent()[0] as Item)[0]).not.toHaveProperty('timeframe');
  });
});

describe('category rules', () => {
  const ACTIONS = [{ type: 'pin', sku: 'GLOW-OK', position: 1 }];

  it('creates one, live at once with a warning, and replaces it keeping the rule id', async () => {
    const s = await setup();
    const made = await s.call('set_category_rule', { category_path: 'camping/lighting', actions: ACTIONS });
    expect(s.changeRows()[0]?.live).toBe(true);
    expect(s.seen[0]).toContain('no inactive state');
    expect(s.sent()[0]).toEqual({
      rule: {
        categoryId: '11',
        rankingType: 'NONE',
        events: [{ action: { type: 'PIN', slot: 1 }, targetType: 'SKU', targetValue: 'GLOW-OK' }],
        applyToSubcategories: false,
        preview: false,
      },
    });
    expect(made.text).toContain('camping/lighting');
    expect(s.changeRows()[0]?.preview?.rows).toContainEqual(
      expect.objectContaining({
        search: 'camping/lighting',
        position: expect.any(Number),
        sku: 'GLOW-OK',
        effect: 'pin at position 1',
      }),
    );
    // A person sees the storefront path, not the service's own one.
    expect(s.seen[0]).toContain('camping/lighting');
    expect(s.seen[0]).not.toContain('1/2/10');
    const ruleId = s.category('camping/lighting')['ruleId'];
    const camping = structuredClone(s.category('camping'));
    await s.call('set_category_rule', {
      category_path: 'camping/lighting',
      actions: [{ type: 'hide', sku: 'GLOW-OOS' }],
    });
    const replaced = (s.sent()[1] as { rule: Item }).rule;
    expect(replaced['ruleId']).toBe(ruleId);
    expect(replaced['rankingBoost']).toBe(5);
    expect((replaced['events'] as Item[]).map((e) => e['targetValue'])).toEqual(['GLOW-OOS']);
    expect(s.category('camping')).toEqual(camping);
  });

  it('deletes, and undo brings the content back as a new rule', async () => {
    const s = await setup();
    await s.call('set_category_rule', { category_path: 'camping/lighting', actions: ACTIONS });
    const gone = await s.call('delete_category_rule', { category_path: 'camping/lighting' });
    expect(s.changeRows()[1]?.live).toBe(true);
    expect(s.sent()[1]).toEqual({ categoryId: '11' });
    expect(s.category('camping/lighting')['ruleId']).toBeNull();
    const back = await s.call('undo_change', { id: idOf(gone) });
    expect(back.structured?.['status']).toBe('applied');
    const rule = (s.sent()[2] as { rule: Item }).rule;
    expect(rule).not.toHaveProperty('ruleId');
    expect(rule['events']).toHaveLength(1);
    expect(s.category('camping/lighting')['ruleId']).toBeTruthy();
  });

  it('undo of a create deletes the rule', async () => {
    const s = await setup();
    const made = await s.call('set_category_rule', { category_path: 'camping/lighting', actions: ACTIONS });
    await s.call('undo_change', { id: idOf(made) });
    expect(s.sent()[1]).toEqual({ categoryId: '11' });
  });

  it.each([
    ['inherited', { parentRuleId: 'crule-0' }],
    ['inherited without an id of its own', { ruleId: null, parentRuleId: 'crule-0' }],
    ['applied to subcategories', { applyToSubcategories: true }],
  ])('leaves a rule that is %s alone', async (_n, over) => {
    const s = await setup();
    Object.assign(s.category('camping'), over);
    for (const [tool, args] of [
      ['set_category_rule', { category_path: 'camping', actions: ACTIONS }],
      ['delete_category_rule', { category_path: 'camping' }],
    ] as const)
      expect((await s.call(tool, args)).text).toContain(ErrorCode.WriteRefused);
    expect(s.sent()).toHaveLength(0);
  });

  it('refuses an unknown path, a path two categories share and a delete without a rule', async () => {
    const s = await setup();
    const unknown = await s.call('set_category_rule', { category_path: 'nope', actions: ACTIONS });
    expect(unknown.text).toContain(ErrorCode.NotFound);
    expect(unknown.text).not.toContain('nope');
    const none = await s.call('delete_category_rule', { category_path: 'camping/lighting' });
    expect(none.text).toContain(ErrorCode.NotFound);
    Object.assign(s.category('camping/lighting'), { urlPath: 'camping' });
    const two = await s.call('delete_category_rule', { category_path: 'camping' });
    expect(two.text).toContain(ErrorCode.WriteRefused);
    expect(s.sent()).toHaveLength(0);
  });
});
