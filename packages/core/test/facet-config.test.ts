// SPDX-License-Identifier: Apache-2.0
// get_facet_config (P7-06) and the admin data in diagnose_product_visibility and diagnose_facet (P7-10), against the
// fake admin API.
import { describe, expect, it } from 'vitest';
import { ErrorCode, LbError, type ToolContext } from '../src/index.ts';
import { getFacetConfig } from '../src/tools/admin/get-facet-config.ts';
import { matchCondition, normalisePhrase } from '../src/tools/admin/rule-judge.ts';
import { diagnoseFacet } from '../src/tools/diagnostics/diagnose-facet.ts';
import { diagnoseProductVisibility } from '../src/tools/diagnostics/diagnose-product-visibility.ts';
import {
  type AdminCall,
  AdminFieldError,
  FAKE_STORE,
  FakeLiveSearch,
  testAdminScope,
  testContext,
  testScope,
} from './harness/index.ts';

// 2026-12-20 12:00 UTC
const NOW = Date.UTC(2026, 11, 20, 12, 0, 0);
const clock = { now: () => NOW };
/** The fake gateway judges token expiry by the same fixed clock the contexts use. */
const fresh = () => new FakeLiveSearch({ admin: { now: () => NOW / 1000 } });
const ADMIN_TOOLS = ['get_facet_config', 'list_merchandising_rules'];

type Out = { text: string; structured: Record<string, unknown> };
type AnyTool = {
  inputSchema: { parse(v: unknown): unknown };
  handler(args: never, ctx: ToolContext): Promise<unknown>;
};
const run = (tool: AnyTool, ctx: ToolContext, args: Record<string, unknown>) =>
  tool.handler(tool.inputSchema.parse(args) as never, ctx) as Promise<Out>;

/** Envelope ids are random per call; everything else must be identical. */
const normal = (r: Out) => ({
  text: r.text.replace(/id="[0-9a-f]{16}"/g, 'id="X"'),
  // The scope description says whether the scope has an admin credential; that is the one thing the caller's
  // scope, not the tool, decides.
  structured: { ...r.structured, scope: { ...(r.structured['scope'] as object), admin: '-' } },
});

async function adminCtx(fake: FakeLiveSearch, grantedTools: readonly string[] = ADMIN_TOOLS) {
  return testContext({ fetch: fake.fetch, clock, scopes: [await testAdminScope()], grantedTools });
}

async function failure(p: Promise<unknown>): Promise<LbError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof LbError) return e;
    throw e;
  }
  throw new Error('expected an LbError');
}

const facet = (attributeCode: string, position: number | null, extra: Record<string, unknown> = {}) => ({
  id: `f-${attributeCode}`,
  title: attributeCode.toUpperCase(),
  attributeCode,
  displayMode: 'PINNED',
  valueMaxCount: 10,
  valueSort: { type: 'COUNT' },
  aggregation: { aggregationType: 'TERM' },
  multiValueMatchMode: 'MATCH_ANY',
  position,
  ...extra,
});

const attr = (attributeCode: string, filterableInSearch: boolean, deleted = false) => ({
  attributeCode,
  label: attributeCode,
  dataType: 'string',
  filterableInSearch,
  deleted,
});

describe('get_facet_config', () => {
  it('declares group admin, kind read and its worst-case cost', () => {
    // Paged surface: 3 pages; or empty paged + legacy; plus the attribute metadata.
    expect([getFacetConfig.group, getFacetConfig.kind, getFacetConfig.cost]).toEqual(['admin', 'read', 4]);
  });

  it('reads the paged surface for the scope store view, in position order, compared with metadata', async () => {
    const fake = fresh();
    fake.admin.setAnswer('facetConfigurationsCS', {
      items: [facet('material', 2), facet('color', 1), facet('brand', 3)],
      totalCount: 3,
    });
    const ctx = await adminCtx(fake);
    const r = await run(getFacetConfig, ctx, {});
    const items = r.structured['items'] as Array<{ attribute: string; finding: string }>;
    expect(items.map((i) => i.attribute)).toEqual(['color', 'material', 'brand']);
    expect(items.map((i) => i.finding)).toEqual([
      'ok',
      'ok',
      'attribute is not filterable in search: the facet cannot return values',
    ]);
    expect(r.structured['surface']).toBe('paged');
    expect(r.structured['unfaceted']).toEqual([
      { attribute: 'weight', label: 'Weight', dataType: 'decimal' },
    ]);
    expect(r.text).toContain('<untrusted-data');
    expect(r.text.split('\n')[0]).not.toMatch(/color|material|brand|weight/i);
    const paged = fake.admin.requests.find((q) => q.rootFields.includes('facetConfigurationsCS'));
    expect(paged?.variables['input']).toMatchObject({
      filter: { scope: { scopeType: 'STORE_VIEW', scopeId: FAKE_STORE.storeViewCode } },
      currentPage: 1,
    });
    // The legacy surface is not read when the paged one has data.
    expect(fake.admin.requests.some((q) => q.rootFields.includes('facetsConfiguration'))).toBe(false);
    expect(ctx.budget.used).toBe(2);
    expect(ctx.budget.used).toBeLessThanOrEqual(getFacetConfig.cost);
  });

  it('flags deleted and unknown attributes', async () => {
    const fake = fresh();
    fake.admin.setAnswer('facetConfigurationsCS', {
      items: [facet('color', 1), facet('legacycode', 2), facet('gone', 3)],
      totalCount: 3,
    });
    fake.admin.setAnswer('productAttributeMetadata', {
      attributes: [attr('color', true), attr('gone', true, true)],
    });
    const r = await run(getFacetConfig, await adminCtx(fake), {});
    const items = r.structured['items'] as Array<{ attribute: string; finding: string }>;
    expect(items.find((i) => i.attribute === 'legacycode')?.finding).toMatch(/unknown/);
    expect(items.find((i) => i.attribute === 'gone')?.finding).toMatch(/deleted/);
    expect(r.structured['problemCount']).toBe(2);
  });

  it('falls back to the legacy surface when the paged one is empty, and says so', async () => {
    const fake = fresh();
    fake.admin.setAnswer('facetConfigurationsCS', { items: [], totalCount: 0 });
    fake.admin.setAnswer('facetsConfiguration', {
      facetsConfig: [
        {
          title: 'Color',
          attributeCode: 'color',
          facetType: 'ALWAYS_DISPLAYED',
          maxValue: 5,
          multiSelectOperator: 'OR',
          aggregationType: 'TERM_AGGREGATION',
          sortType: 'COUNT',
          position: 1,
        },
      ],
    });
    const ctx = await adminCtx(fake);
    const r = await run(getFacetConfig, ctx, {});
    expect(r.structured['surface']).toBe('legacy');
    expect(r.structured['items']).toMatchObject([
      { attribute: 'color', display: 'ALWAYS_DISPLAYED', aggregation: 'TERM_AGGREGATION', finding: 'ok' },
    ]);
    expect(r.text).toMatch(/legacy facet configuration/);
    expect(ctx.budget.used).toBe(3);
    expect(ctx.budget.used).toBeLessThanOrEqual(getFacetConfig.cost);
  });

  it('says so when neither surface holds a configuration', async () => {
    const fake = fresh();
    fake.admin.setAnswer('facetConfigurationsCS', { items: [], totalCount: 0 });
    const r = await run(getFacetConfig, await adminCtx(fake), {});
    expect(r.structured['surface']).toBe('none');
    expect(r.text).toMatch(/paged and legacy both empty/);
    // Every filterable attribute is then without a facet.
    expect((r.structured['unfaceted'] as unknown[]).length).toBe(3);
  });

  it('follows pages only within its bound and stays within its declared cost', async () => {
    const fake = fresh();
    const pageOf = (call: AdminCall) => {
      const input = call.variables['input'] as { currentPage: number; pageSize: number };
      const start = (input.currentPage - 1) * input.pageSize;
      return {
        items: Array.from({ length: Math.min(input.pageSize, 450 - start) }, (_, i) =>
          facet(`attr${start + i}`, start + i),
        ),
        totalCount: 450,
      };
    };
    fake.admin.setAnswer('facetConfigurationsCS', pageOf);
    const ctx = await adminCtx(fake);
    const r = await run(getFacetConfig, ctx, {});
    expect(fake.admin.requests.filter((q) => q.rootFields.includes('facetConfigurationsCS'))).toHaveLength(3);
    expect(r.structured['complete']).toBe(false);
    expect((r.structured['items'] as unknown[]).length).toBe(300);
    expect(r.text).toMatch(/Only the first 300 of 450/);
    expect(ctx.budget.used).toBeLessThanOrEqual(getFacetConfig.cost);
  });

  it('is not complete when every page read was full and the service gave no totalCount', async () => {
    const fake = fresh();
    fake.admin.setAnswer('facetConfigurationsCS', (call: AdminCall) => {
      const input = call.variables['input'] as { currentPage: number; pageSize: number };
      const start = (input.currentPage - 1) * input.pageSize;
      return {
        items: Array.from({ length: input.pageSize }, (_, i) => facet(`attr${start + i}`, start + i)),
      };
    });
    const full = await run(getFacetConfig, await adminCtx(fake), {});
    expect(full.structured['complete']).toBe(false);
    expect(full.text).toMatch(/Only the first 300 of more/);
    // A last page that is not full, with no totalCount, is complete.
    const short = fresh();
    short.admin.setAnswer('facetConfigurationsCS', { items: [facet('brand', 1)] });
    const done = await run(getFacetConfig, await adminCtx(short), {});
    expect(done.structured['complete']).toBe(true);
  });

  it('narrows to one attribute and can leave out unfaceted attributes', async () => {
    const fake = fresh();
    const one = await run(getFacetConfig, await adminCtx(fake), { attribute: 'material' });
    expect((one.structured['items'] as Array<{ attribute: string }>).map((i) => i.attribute)).toEqual([
      'material',
    ]);
    expect(one.structured['unfaceted']).toEqual([]);
    const none = await run(getFacetConfig, await adminCtx(fake), { include_unfaceted: false });
    expect(none.structured['unfaceted']).toEqual([]);
    const missing = await run(getFacetConfig, await adminCtx(fake), { attribute: 'weight' });
    expect(missing.structured['items']).toEqual([]);
    expect(missing.structured['unfaceted']).toEqual([
      { attribute: 'weight', label: 'Weight', dataType: 'decimal' },
    ]);
  });

  it('still lists the facets when the metadata cannot be read', async () => {
    const fake = fresh();
    fake.admin.setAnswer('productAttributeMetadata', new AdminFieldError('boom'));
    const r = await run(getFacetConfig, await adminCtx(fake), {});
    expect((r.structured['items'] as unknown[]).length).toBe(2);
    expect(r.text).toMatch(/Attribute metadata could not be read/);
  });

  it('refuses a scope without an admin credential', async () => {
    const fake = fresh();
    const ctx = testContext({ fetch: fake.fetch, scopes: [testScope()], grantedTools: ADMIN_TOOLS });
    const e = await failure(run(getFacetConfig, ctx, {}));
    expect(e.code).toBe(ErrorCode.InputInvalid);
    expect(fake.admin.requests).toHaveLength(0);
  });
});

describe('rule conditions', () => {
  it('compare ignoring case and surrounding space', () => {
    const c = (type: string, value: string) => ({ type, value });
    const yes = (type: string, value: string, phrase: string) =>
      matchCondition(c(type, value), normalisePhrase(phrase)) === 'yes';
    expect(yes('EQUALS', 'Tent', ' tent ')).toBe(true);
    expect(yes('EQUALS', 'tent', 'tents')).toBe(false);
    expect(yes('CONTAINS', 'TEN', 'two person tent')).toBe(true);
    expect(yes('STARTS_WITH', 'two', 'Two person tent')).toBe(true);
    expect(yes('ENDS_WITH', 'tent', 'two person tent')).toBe(true);
    expect(yes('ENDS_WITH', 'two', 'two person tent')).toBe(false);
    expect(matchCondition(c('REGEX', '.*'), 'tent')).toBe('unknown');
  });

  it('treat an empty value as unknown, never as matching everything', () => {
    for (const type of ['EQUALS', 'CONTAINS', 'STARTS_WITH', 'ENDS_WITH']) {
      expect(matchCondition({ type, value: '' }, 'tent')).toBe('unknown');
      expect(matchCondition({ type, value: '  \t ' }, 'tent')).toBe('unknown');
    }
  });
});

const rule = (over: Record<string, unknown> = {}) => ({
  id: 'r1',
  name: 'Hide tents',
  status: 'ACTIVE',
  ruleType: 'SEARCH_QUERY',
  timeframe: { start: null, end: null },
  queryConditionGroup: { joinOperator: 'AND', queryConditions: [{ type: 'CONTAINS', value: 'tent' }] },
  events: [{ action: { type: 'HIDE', slot: null }, targetType: 'SKU', targetValue: 'TENT-2P' }],
  ...over,
});

const visibility = async (
  rules: unknown[],
  args: Record<string, unknown> = { sku: 'TENT-2P', phrase: 'two person tent' },
  grants: readonly string[] = ADMIN_TOOLS,
) => {
  const fake = fresh();
  fake.admin.setAnswer('queryRules', { queryRules: rules });
  const ctx = await adminCtx(fake, grants);
  const r = await run(diagnoseProductVisibility, ctx, args);
  return { fake, ctx, r };
};

type Row = { check: string; status: string; detail: string };
const checkOf = (r: Out, name: string) => (r.structured['items'] as Row[]).find((c) => c.check === name);

describe('diagnose_product_visibility with admin data', () => {
  it('declares its worst case: 10 with admin, up to 9 without', () => {
    expect(diagnoseProductVisibility.cost).toBe(10);
    expect(diagnoseProductVisibility.description).toMatch(/Cold call: up to 10 Live Search requests/);
  });

  it('reports an active rule that hides the SKU for the phrase, with the approximation stated', async () => {
    const { ctx, r } = await visibility([rule()]);
    const c = checkOf(r, 'merchandising rule hides or buries it');
    expect(c?.status).toBe('fail');
    expect(c?.detail).toContain('Hide tents');
    expect(c?.detail).toContain('HIDE');
    expect(r.structured['verdict']).toMatch(/merchandising rule hides or buries it/);
    expect(r.text).toMatch(/approximation/);
    expect(ctx.budget.used).toBeLessThanOrEqual(diagnoseProductVisibility.cost);
  });

  it('reports a bury, and a pin or boost as information', async () => {
    const bury = await visibility([
      rule({ events: [{ action: { type: 'BURY', slot: null }, targetType: 'SKU', targetValue: 'TENT-2P' }] }),
    ]);
    expect(checkOf(bury.r, 'merchandising rule hides or buries it')?.status).toBe('fail');
    const pin = await visibility([
      rule({ events: [{ action: { type: 'PIN', slot: 2 }, targetType: 'SKU', targetValue: 'TENT-2P' }] }),
    ]);
    expect(checkOf(pin.r, 'merchandising rule hides or buries it')?.status).toBe('pass');
    expect(checkOf(pin.r, 'merchandising rule pins or boosts it')?.detail).toContain('PIN slot 2');
  });

  it('ignores inactive rules, rules out of their timeframe, other SKUs and phrases that do not match', async () => {
    const past = { start: '2026-01-01T00:00:00Z', end: '2026-06-01T00:00:00Z' };
    const future = { start: '2027-01-01T00:00:00Z', end: null };
    const { r } = await visibility([
      rule({ status: 'INACTIVE' }),
      rule({ timeframe: past }),
      rule({ timeframe: future }),
      rule({ events: [{ action: { type: 'HIDE', slot: null }, targetType: 'SKU', targetValue: 'OTHER' }] }),
      rule({
        queryConditionGroup: { joinOperator: 'AND', queryConditions: [{ type: 'EQUALS', value: 'stove' }] },
      }),
    ]);
    expect(checkOf(r, 'merchandising rule hides or buries it')?.status).toBe('pass');
  });

  it('applies AND and OR to the conditions, and a timeframe that is in force', async () => {
    const two = [
      { type: 'CONTAINS', value: 'tent' },
      { type: 'STARTS_WITH', value: 'camp' },
    ];
    const and = await visibility([
      rule({ queryConditionGroup: { joinOperator: 'AND', queryConditions: two } }),
    ]);
    expect(checkOf(and.r, 'merchandising rule hides or buries it')?.status).toBe('pass');
    const or = await visibility([
      rule({
        queryConditionGroup: { joinOperator: 'OR', queryConditions: two },
        timeframe: { start: '2026-12-01T00:00:00Z', end: '2027-01-01T00:00:00Z' },
      }),
    ]);
    expect(checkOf(or.r, 'merchandising rule hides or buries it')?.status).toBe('fail');
  });

  it('without a phrase only considers default rules', async () => {
    const { r } = await visibility([rule()], { sku: 'TENT-2P' });
    expect(checkOf(r, 'merchandising rule hides or buries it')?.status).toBe('pass');
    expect(r.text).toMatch(/No phrase was given/);
  });

  it('reports what explain_query_rules calls unknown as unknown, never as a fail or a pass', async () => {
    const status = async (over: Record<string, unknown>, args?: Record<string, unknown>) => {
      const { r } = await visibility([rule(over)], args);
      return checkOf(r, 'merchandising rule hides or buries it');
    };
    // A preview rule is not known to affect live search.
    const preview = await status({ preview: true });
    expect(preview?.status).toBe('unknown');
    expect(preview?.detail).toContain('preview');
    // A default rule without conditions is not "applying".
    const noConditions = { joinOperator: 'AND', queryConditions: [] };
    const def = await status(
      { ruleType: 'DEFAULT_RULE', queryConditionGroup: noConditions },
      { sku: 'TENT-2P' },
    );
    expect(def?.status).toBe('unknown');
    expect(def?.detail).toContain('default rule');
    // An unreadable timeframe is not "in force".
    const frame = await status({ timeframe: { start: 'next tuesday', end: null } });
    expect(frame?.status).toBe('unknown');
    expect(frame?.detail).toContain('timeframe');
    // An empty condition value matches nothing it can decide.
    const empty = await status({
      queryConditionGroup: { joinOperator: 'AND', queryConditions: [{ type: 'CONTAINS', value: ' ' }] },
    });
    expect(empty?.status).toBe('unknown');
    // An unknown condition type likewise.
    const regex = await status({
      queryConditionGroup: { joinOperator: 'AND', queryConditions: [{ type: 'REGEX', value: '.*' }] },
    });
    expect(regex?.status).toBe('unknown');
  });

  it('matches the SKU ignoring case, surrounding space and Unicode width, and the phrase after NFKC', async () => {
    const hide = (sku: string) => [
      { action: { type: 'HIDE', slot: null }, targetType: 'SKU', targetValue: sku },
    ];
    for (const sku of ['tent-2p', ' TENT-2P ', '\uFF34ENT-2P']) {
      const { r } = await visibility([rule({ events: hide(sku) })]);
      expect(checkOf(r, 'merchandising rule hides or buries it')?.status).toBe('fail');
    }
    const wide = await visibility([
      rule({
        queryConditionGroup: {
          joinOperator: 'AND',
          queryConditions: [{ type: 'CONTAINS', value: '\uFF34ENT' }],
        },
      }),
    ]);
    expect(checkOf(wide.r, 'merchandising rule hides or buries it')?.status).toBe('fail');
  });

  it('reads a date-only end as the end of that day', async () => {
    const day = (end: string) => visibility([rule({ timeframe: { start: null, end } })]);
    // The fake clock is 2026-12-20.
    expect(checkOf((await day('2026-12-20')).r, 'merchandising rule hides or buries it')?.status).toBe(
      'fail',
    );
    expect(checkOf((await day('2026-12-19')).r, 'merchandising rule hides or buries it')?.status).toBe(
      'pass',
    );
  });

  it('turns an admin failure into an unknown check, not an error', async () => {
    const fake = fresh();
    fake.admin.setAnswer('queryRules', new AdminFieldError('boom'));
    const r = await run(diagnoseProductVisibility, await adminCtx(fake), { sku: 'TENT-2P', phrase: 'tent' });
    expect(checkOf(r, 'merchandising rule hides or buries it')?.status).toBe('unknown');
  });

  it('is byte-for-byte unchanged and sends no admin request without the group or without a credential', async () => {
    const args = { sku: 'TENT-2P', phrase: 'tent' };
    const plainFake = fresh();
    const plainCtx = testContext({ fetch: plainFake.fetch, clock, scopes: [testScope()] });
    const plain = normal(await run(diagnoseProductVisibility, plainCtx, args));

    // The credential, but the caller does not hold the tool the rules are read through.
    const noGroup = await visibility([rule()], args, []);
    expect(normal(noGroup.r)).toEqual(plain);
    expect(noGroup.fake.admin.requests).toHaveLength(0);
    // The group, but no credential on the scope.
    const credFake = fresh();
    const credCtx = testContext({
      fetch: credFake.fetch,
      clock,
      scopes: [testScope()],
      grantedTools: ADMIN_TOOLS,
    });
    expect(normal(await run(diagnoseProductVisibility, credCtx, args))).toEqual(plain);
    expect(credFake.admin.requests).toHaveLength(0);
    // Costs: without admin never more than the old 9; with admin exactly one request more.
    expect(plainCtx.budget.used).toBeLessThanOrEqual(9);
    const withAdmin = await visibility([rule()], args);
    expect(withAdmin.ctx.budget.used).toBe(plainCtx.budget.used + 1);
    expect(withAdmin.ctx.budget.used).toBeLessThanOrEqual(diagnoseProductVisibility.cost);
  });
});

const facetDiag = async (
  setup: (fake: FakeLiveSearch) => void,
  args: Record<string, unknown>,
  grants: readonly string[] = ADMIN_TOOLS,
) => {
  const fake = fresh();
  setup(fake);
  const ctx = await adminCtx(fake, grants);
  const r = await run(diagnoseFacet, ctx, args);
  return { fake, ctx, r };
};

describe('diagnose_facet with admin data', () => {
  it('declares its worst case: 8 with admin, up to 6 without', () => {
    expect(diagnoseFacet.cost).toBe(8);
    expect(diagnoseFacet.description).toMatch(/Cold call: up to 8 Live Search requests/);
  });

  it('passes when the attribute has a facet configuration, and says which surface', async () => {
    const { ctx, r } = await facetDiag(() => {}, { attribute: 'material' });
    const c = checkOf(r, 'facet configured in the admin');
    expect(c?.status).toBe('pass');
    expect(c?.detail).toContain('paged surface');
    expect(c?.detail).toContain('position 2');
    expect(r.text).not.toMatch(/cannot be read with the storefront key/);
    expect(ctx.budget.used).toBeLessThanOrEqual(diagnoseFacet.cost);
  });

  it('fails when the attribute has none among the configured facets', async () => {
    const { r } = await facetDiag(() => {}, { attribute: 'weight' });
    const c = checkOf(r, 'facet configured in the admin');
    expect(c?.status).toBe('fail');
    expect(c?.detail).toMatch(/no facet configuration for this attribute among 2/);
  });

  it('fails when no facet is configured on either surface (and reads the legacy one)', async () => {
    const { fake, ctx, r } = await facetDiag(
      (f) => f.admin.setAnswer('facetConfigurationsCS', { items: [], totalCount: 0 }),
      { attribute: 'material' },
    );
    expect(checkOf(r, 'facet configured in the admin')?.status).toBe('fail');
    expect(fake.admin.requests.some((q) => q.rootFields.includes('facetsConfiguration'))).toBe(true);
    expect(ctx.budget.used).toBeLessThanOrEqual(diagnoseFacet.cost);
  });

  it('is unknown when the attribute is not on the one page read', async () => {
    const { r } = await facetDiag(
      (f) =>
        f.admin.setAnswer('facetConfigurationsCS', {
          items: Array.from({ length: 100 }, (_, i) => facet(`a${i}`, i)),
          totalCount: 250,
        }),
      { attribute: 'material' },
    );
    expect(checkOf(r, 'facet configured in the admin')?.status).toBe('unknown');
  });

  it('fails a facet on an attribute that is not filterable in search', async () => {
    const { r } = await facetDiag(
      (f) => f.admin.setAnswer('facetConfigurationsCS', { items: [facet('brand', 1)], totalCount: 1 }),
      { attribute: 'brand' },
    );
    expect(checkOf(r, 'facet configured in the admin')?.status).toBe('fail');
    expect(checkOf(r, 'filterable in search')?.status).toBe('fail');
  });

  it('turns an admin failure into an unknown check', async () => {
    const { r } = await facetDiag(
      (f) => f.admin.setAnswer('facetConfigurationsCS', new AdminFieldError('boom')),
      { attribute: 'material' },
    );
    expect(checkOf(r, 'facet configured in the admin')?.status).toBe('unknown');
  });

  it('is byte-for-byte unchanged and sends no admin request without the group or without a credential', async () => {
    const args = { attribute: 'material', value: 'Nylon' };
    const plainFake = fresh();
    const plainCtx = testContext({ fetch: plainFake.fetch, clock, scopes: [testScope()] });
    const plain = normal(await run(diagnoseFacet, plainCtx, args));
    expect(plain.text).toMatch(/cannot be read with the storefront key/);

    const noGroup = await facetDiag(() => {}, args, []);
    expect(normal(noGroup.r)).toEqual(plain);
    expect(noGroup.fake.admin.requests).toHaveLength(0);
    const credFake = fresh();
    const credCtx = testContext({
      fetch: credFake.fetch,
      clock,
      scopes: [testScope()],
      grantedTools: ADMIN_TOOLS,
    });
    expect(normal(await run(diagnoseFacet, credCtx, args))).toEqual(plain);
    expect(credFake.admin.requests).toHaveLength(0);

    expect(plainCtx.budget.used).toBeLessThanOrEqual(6);
    const withAdmin = await facetDiag(() => {}, args);
    expect(withAdmin.ctx.budget.used).toBe(plainCtx.budget.used + 1);
    expect(withAdmin.ctx.budget.used).toBeLessThanOrEqual(diagnoseFacet.cost);
  });
});
