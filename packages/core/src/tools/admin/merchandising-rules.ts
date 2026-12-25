// SPDX-License-Identifier: Apache-2.0
// list_merchandising_rules and get_merchandising_rule (ADR-0020, P7-04), plus the rule model that explain_query_rules
// shares. Every name, description, condition value, SKU, note, category name and path is upstream text: it only ever
// appears inside data blocks (ADR-0008).
import { z } from 'zod';
import type { ToolContext } from '../../context.ts';
import { ErrorCode, LbError } from '../../errors.ts';
import { queryAdmin } from '../../graphql/admin-client.ts';
import { defineDocument } from '../../graphql/document.ts';
import { trimSlashes } from '../../livesearch/categories.ts';
import {
  type AdminScope,
  describeScope,
  requireAdminScope,
  scopeFingerprint,
} from '../../livesearch/scope.ts';
import { shapeResult } from '../../output/result.ts';
import { bindingHash, decodeCursor, encodeCursor } from '../../paging.ts';
import { defineTool, type ToolDefinition } from '../../tool.ts';
import { cursorArg, formatArg, limitArg, resolveScope, scopeArg, skuArg } from '../common.ts';
import { adminPageLinks, linksField, withAdminLink } from './links.ts';
import { sameSku, scheduleState } from './rule-judge.ts';

export { scheduleState };

// ---------------------------------------------------------------- documents

interface RawEvent {
  action: { type: string | null; slot: number | null } | null;
  targetType: string | null;
  targetValue: string | null;
  notes: string | null;
}

interface RawQueryRule {
  id: string;
  name: string | null;
  description: string | null;
  queryConditionGroup: {
    joinOperator: string | null;
    queryConditions: Array<{ type: string | null; value: string | null } | null> | null;
  } | null;
  events: Array<RawEvent | null> | null;
  timeframe: { start: string | null; end: string | null } | null;
  status: string | null;
  preview: boolean | null;
  rankingType: string | null;
  trendingWindow: string | null;
  lastUpdatedAt: string | null;
  ruleType: string | null;
  rankingBoost: number | null;
}

export interface QueryRulesData {
  queryRules: { queryRules: Array<RawQueryRule | null> | null } | null;
}

interface RawCategoryRule {
  ruleId: string | null;
  rankingType: string | null;
  trendingWindow: string | null;
  applyToSubcategories: boolean | null;
  parentRuleId: string | null;
  ruleUpdated: string | null;
  categoryId: string | null;
  categoryName: string | null;
  level: number | null;
  urlPath: string | null;
  path: string | null;
  rankingBoost: number | null;
  events?: Array<RawEvent | null> | null;
}

interface CategoryRulesData {
  categoryRules: { categoryRules: Array<RawCategoryRule | null> | null } | null;
}

interface CategoryRuleDetailData {
  categoryRuleDetail: RawCategoryRule | null;
}

/** All search rules of the store view in the scope headers. No arguments: paging and filtering are ours. */
const QUERY_RULES_DOCUMENT = defineDocument<QueryRulesData, Record<string, never>>(
  `query LbAdminQueryRules {
  queryRules {
    queryRules {
      id name description
      queryConditionGroup { joinOperator queryConditions { type value } }
      events { action { type slot } targetType targetValue notes }
      timeframe { start end }
      status preview rankingType trendingWindow lastUpdatedAt ruleType rankingBoost
    }
  }
}`,
  { api: 'admin' },
);

const CATEGORY_RULE_FIELDS =
  'ruleId rankingType trendingWindow applyToSubcategories parentRuleId ruleUpdated categoryId categoryName level urlPath path rankingBoost';

/**
 * The service always returns every category of the store view, with or without a rule: 6.4 MB was seen for 22,000
 * categories, so these lists get the same cap as the storefront category tree.
 */
export const CATEGORY_LIST_MAX_BYTES: number = 12 * 1024 * 1024;

const CATEGORY_RULES_DOCUMENT = defineDocument<CategoryRulesData, Record<string, never>>(
  `query LbAdminCategoryRules { categoryRules { categoryRules { ${CATEGORY_RULE_FIELDS} } } }`,
  { api: 'admin', maxResponseBytes: CATEGORY_LIST_MAX_BYTES },
);

const CATEGORY_RULE_DETAIL_DOCUMENT = defineDocument<CategoryRuleDetailData, { path: string }>(
  `query LbAdminCategoryRuleDetail($path: String) {
  categoryRuleDetail(path: $path) {
    ${CATEGORY_RULE_FIELDS}
    events { action { type slot } targetType targetValue notes }
  }
}`,
  { api: 'admin' },
);

// ---------------------------------------------------------------- model

export type ScheduleState = 'always' | 'in_window' | 'before_start' | 'ended' | 'unknown';

export interface RuleCondition {
  readonly type: string;
  readonly value: string;
}

export interface RuleAction {
  readonly type: string;
  readonly sku: string;
  readonly targetType: string;
  readonly slot?: number;
  readonly notes?: string;
}

export interface MerchRule {
  readonly kind: 'search' | 'category';
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly status: 'active' | 'inactive' | 'unknown';
  readonly preview?: boolean;
  readonly ruleType?: string;
  readonly join?: string;
  readonly conditions: readonly RuleCondition[];
  readonly actions: readonly RuleAction[];
  readonly timeframe?: { readonly start?: string; readonly end?: string };
  readonly schedule: ScheduleState;
  readonly rankingType?: string;
  readonly trendingWindow?: string;
  readonly rankingBoost?: number;
  readonly lastUpdated?: string;
  readonly path?: string;
  readonly applyToSubcategories?: boolean;
  /** True when `actions` were not read (category rules in a list: events need one detail request per category). */
  readonly actionsNotRead?: boolean;
}

const opt = <T>(v: T | null | undefined): T | undefined => (v === null || v === undefined ? undefined : v);

const actionsOf = (events: Array<RawEvent | null> | null | undefined): RuleAction[] =>
  (events ?? [])
    .filter((e): e is RawEvent => e !== null)
    .map((e) => {
      const slot = opt(e.action?.slot);
      const notes = opt(e.notes);
      return {
        type: (e.action?.type ?? 'UNKNOWN').toUpperCase(),
        sku: e.targetValue ?? '',
        targetType: e.targetType ?? '',
        ...(slot === undefined ? {} : { slot }),
        ...(notes === undefined || notes === '' ? {} : { notes }),
      };
    });

const statusOf = (s: string | null): MerchRule['status'] =>
  s === 'ACTIVE' ? 'active' : s === 'INACTIVE' ? 'inactive' : 'unknown';

export function searchRule(raw: RawQueryRule, now: number): MerchRule {
  const tf = raw.timeframe;
  const timeframe =
    tf === null
      ? undefined
      : { ...(tf.start ? { start: tf.start } : {}), ...(tf.end ? { end: tf.end } : {}) };
  const conditions = (raw.queryConditionGroup?.queryConditions ?? [])
    .filter((c): c is NonNullable<typeof c> => c !== null)
    .map((c) => ({ type: (c.type ?? 'UNKNOWN').toUpperCase(), value: c.value ?? '' }));
  return compactRule({
    kind: 'search',
    id: raw.id,
    name: raw.name ?? '',
    description: opt(raw.description) || undefined,
    status: statusOf(raw.status),
    preview: opt(raw.preview),
    ruleType: opt(raw.ruleType),
    join: opt(raw.queryConditionGroup?.joinOperator)?.toUpperCase(),
    conditions,
    actions: actionsOf(raw.events),
    timeframe: timeframe && Object.keys(timeframe).length > 0 ? timeframe : undefined,
    schedule: scheduleState(timeframe, now),
    rankingType: opt(raw.rankingType),
    trendingWindow: opt(raw.trendingWindow),
    rankingBoost: opt(raw.rankingBoost),
    lastUpdated: opt(raw.lastUpdatedAt),
  });
}

export function categoryRule(raw: RawCategoryRule, detail: boolean): MerchRule {
  return compactRule({
    kind: 'category',
    id: raw.ruleId ?? '',
    name: raw.categoryName ?? '',
    // The category rule API has no status field: a rule that exists is reported as unknown, never as active.
    status: 'unknown',
    conditions: [],
    actions: detail ? actionsOf(raw.events) : [],
    actionsNotRead: detail ? undefined : true,
    schedule: 'always',
    rankingType: opt(raw.rankingType),
    trendingWindow: opt(raw.trendingWindow),
    rankingBoost: opt(raw.rankingBoost),
    lastUpdated: opt(raw.ruleUpdated),
    path: raw.path ?? raw.urlPath ?? undefined,
    applyToSubcategories: opt(raw.applyToSubcategories),
  });
}

function compactRule(r: { [K in keyof MerchRule]?: MerchRule[K] | undefined }): MerchRule {
  return Object.fromEntries(Object.entries(r).filter(([, v]) => v !== undefined)) as unknown as MerchRule;
}

export async function readSearchRules(ctx: ToolContext, scope: AdminScope): Promise<MerchRule[]> {
  const { data } = await queryAdmin(ctx, scope, QUERY_RULES_DOCUMENT, {}, { cache: false });
  const now = ctx.clock.now();
  return (data.queryRules?.queryRules ?? [])
    .filter((r): r is RawQueryRule => r !== null)
    .map((r) => searchRule(r, now));
}

// ---------------------------------------------------------------- text for rows

const lower = (s: string): string => s.toLowerCase().replace(/_/g, ' ');

export const conditionsText = (r: MerchRule): string =>
  r.conditions.length === 0
    ? ''
    : `${r.join ?? '?'}: ${r.conditions.map((c) => `${lower(c.type)} "${c.value}"`).join('; ')}`;

export const actionText = (a: RuleAction): string =>
  `${lower(a.type)} ${a.sku}${a.slot === undefined ? '' : ` at slot ${a.slot}`}`;

export const actionsText = (r: MerchRule): string =>
  r.actionsNotRead ? '(not read in a list)' : r.actions.map(actionText).join('; ');

export const rankingText = (r: MerchRule): string => {
  if (r.rankingType === undefined || r.rankingType === 'NONE')
    return r.rankingBoost === undefined ? '' : `boost ${r.rankingBoost}`;
  const win = r.trendingWindow === undefined ? '' : ` (${r.trendingWindow.toLowerCase()} window)`;
  return `${lower(r.rankingType)}${win}${r.rankingBoost === undefined ? '' : ` boost ${r.rankingBoost}`}`;
};

export const scheduleText = (r: MerchRule): string =>
  r.kind === 'category'
    ? 'no schedule in the API'
    : r.timeframe === undefined
      ? r.schedule === 'unknown'
        ? 'unknown'
        : 'always'
      : `${r.schedule.replace(/_/g, ' ')} (${r.timeframe.start ?? 'open'} to ${r.timeframe.end ?? 'open'})`;

const RULE_COLUMNS = [
  'id',
  'name',
  'kind',
  'status',
  'schedule',
  'conditions',
  'actions',
  'ranking',
  'updated',
  'path',
  'description',
] as const;

function ruleRow(r: MerchRule): Record<string, string> {
  return {
    id: r.id,
    name: r.name,
    kind: r.kind,
    status: r.status + (r.preview === true ? ' (preview)' : ''),
    schedule: scheduleText(r),
    conditions: conditionsText(r),
    actions: actionsText(r),
    ranking: rankingText(r),
    updated: r.lastUpdated ?? '',
    path: r.path ?? '',
    description: r.description ?? '',
  };
}

const SCHEDULE_NOTE =
  'Schedule state compares the rule timeframe with this server\'s clock (now). The service\'s timeframe date format is not documented: a value that cannot be parsed as an ISO date is reported as unknown. A status of active with a schedule other than "always" or "in window" means the rule is not in force now.';
const CATEGORY_NOTE =
  'Category rules have no status or schedule in the admin API, so their status is unknown, and a category list does not carry their actions (get_merchandising_rule with category_path does).';

// ---------------------------------------------------------------- list

/** Category rules whose details are read when filtering by SKU: the worst case is declared in `cost`. */
export const MAX_CATEGORY_DETAILS = 8;

const listInput = z.object({
  kind: z
    .enum(['search', 'category', 'all'])
    .default('search')
    .describe('search: search query rules (default). category: category rules. all: both.'),
  status: z.enum(['active', 'inactive']).optional().describe('Only search rules with this status.'),
  condition_text: z
    .string()
    .min(1)
    .max(128)
    .optional()
    .describe('Only search rules with a condition value containing this text, ignoring case (e.g. "lamp").'),
  sku: skuArg.optional().describe('Only rules with an action on this SKU (e.g. "TENT-2P").'),
  scope: scopeArg,
  limit: limitArg(100, 20),
  cursor: cursorArg,
  format: formatArg,
});

export const listMerchandisingRules: ToolDefinition = defineTool({
  name: 'list_merchandising_rules',
  title: 'List merchandising rules',
  description:
    'List Live Search merchandising rules (admin API): search rules, or category rules with kind, showing conditions, pin/bury/boost/hide actions, schedule and status; filter by status, condition text or SKU. Use explain_query_rules for why a SKU ranks as it does for a phrase. Cold call: up to 10 Live Search requests, only when category rules are filtered by sku (one more per category rule checked, at most 8); otherwise 1 admin request for the default kind (search) or for category, 2 for all. Paged: pass nextCursor back as cursor.',
  kind: 'read',
  group: 'admin',
  // queryRules (1) + categoryRules (1) + categoryRuleDetail for at most MAX_CATEGORY_DETAILS categories.
  cost: 2 + MAX_CATEGORY_DETAILS,
  inputSchema: listInput,
  async handler(args, ctx) {
    const scope = resolveScope(ctx, args);
    const admin = requireAdminScope(scope, 'list_merchandising_rules');
    const binding = bindingHash({
      tool: 'list_merchandising_rules',
      scope: scopeFingerprint(scope),
      kind: args.kind,
      status: args.status ?? null,
      text: args.condition_text?.toLowerCase() ?? null,
      sku: args.sku?.toLowerCase() ?? null,
    });
    const paging =
      args.cursor === undefined ? { page: 1, size: args.limit } : decodeCursor(args.cursor, binding);
    const page = typeof paging.page === 'number' ? paging.page : 1;
    const size = Math.min(paging.size, ctx.limits.maxRows);
    const notes: string[] = [];

    let rules: MerchRule[] = [];
    if (args.kind !== 'category') {
      rules = (await readSearchRules(ctx, admin)).filter(
        (r) =>
          (args.status === undefined || r.status === args.status) &&
          (args.condition_text === undefined ||
            r.conditions.some((c) =>
              c.value.toLowerCase().includes(args.condition_text?.toLowerCase() ?? ''),
            )) &&
          (args.sku === undefined || r.actions.some((a) => sameSku(a.sku, args.sku ?? ''))),
      );
    }
    if (args.kind !== 'search') {
      const { data } = await queryAdmin(ctx, admin, CATEGORY_RULES_DOCUMENT, {}, { cache: false });
      const all = (data.categoryRules?.categoryRules ?? []).filter((c): c is RawCategoryRule => c !== null);
      const withRule = all.filter((c) => c.ruleId !== null && c.ruleId !== '');
      notes.push(CATEGORY_NOTE);
      if (all.length > withRule.length)
        notes.push(`${all.length - withRule.length} categor(ies) without a rule were left out.`);
      if (args.status !== undefined || args.condition_text !== undefined) {
        notes.push(
          'Category rules have no status or conditions, so the status and condition_text filters leave them out.',
        );
      } else if (args.sku === undefined) {
        rules.push(...withRule.map((c) => categoryRule(c, false)));
      } else {
        const checked = withRule.slice(0, MAX_CATEGORY_DETAILS);
        for (const c of checked) {
          if (c.path === null || c.path === '') continue;
          const detail = await queryAdmin(
            ctx,
            admin,
            CATEGORY_RULE_DETAIL_DOCUMENT,
            { path: c.path },
            { cache: false },
          );
          const d = detail.data.categoryRuleDetail;
          if (d === null) continue;
          const rule = categoryRule({ ...c, ...d }, true);
          if (rule.actions.some((a) => sameSku(a.sku, args.sku ?? ''))) rules.push(rule);
        }
        if (withRule.length > checked.length)
          notes.push(
            `Only the first ${MAX_CATEGORY_DETAILS} of ${withRule.length} category rules were checked for this SKU (one request each); the rest were not.`,
          );
      }
    }

    const start = (page - 1) * size;
    const items = rules.slice(start, start + size);
    const nextCursor = start + size < rules.length ? encodeCursor(page + 1, size, binding) : undefined;
    if (rules.length === 0) notes.push('No rule matches the filters.');
    if (items.some((r) => r.kind === 'search')) notes.push(SCHEDULE_NOTE);
    const links = adminPageLinks(scope, [
      ...(args.kind === 'category' ? [] : (['search-rules'] as const)),
      ...(args.kind === 'search' ? [] : (['category-rules'] as const)),
    ]);
    notes.push(...links.notes);
    const unknownStatus = items.some((r) => r.kind === 'search' && r.status === 'unknown');
    if (unknownStatus)
      notes.push('Some search rules have a status value this tool does not know; it is reported as unknown.');

    return shapeResult(ctx, {
      summary: `${rules.length} merchandising rule(s) match in scope "${scope.name}"; showing ${items.length} from row ${rules.length === 0 ? 0 : start + 1}.`,
      notes,
      format: args.format,
      blocks: [{ source: 'merchandising rules', rows: items.map(ruleRow), columns: RULE_COLUMNS }],
      structured: {
        scope: describeScope(scope),
        totalCount: rules.length,
        page,
        items: items.map((r) =>
          withAdminLink(scope, 'search-rules', r.kind === 'search' ? r.id : undefined, r),
        ),
        ...linksField(links.structured),
        ...(nextCursor === undefined ? {} : { nextCursor }),
      },
    });
  },
});

// ---------------------------------------------------------------- get

const getInput = z.object({
  id: z
    .string()
    .min(1)
    .max(128)
    .optional()
    .describe('Search rule id, as list_merchandising_rules shows it (e.g. "rule-1").'),
  category_path: z
    .string()
    .min(1)
    .max(256)
    // biome-ignore lint/suspicious/noControlCharactersInRegex: refusing control characters is the point
    .regex(/^[^\u0000-\u001f\u007f]+$/, 'a category path such as camping/tents')
    .optional()
    .describe(
      'Category URL path of a category rule (e.g. "camping/tents"), or its path as list_merchandising_rules shows it.',
    ),
  scope: scopeArg,
  format: formatArg,
});

/**
 * The service's own path (such as 1/2/10) for a category URL path: `categoryRuleDetail` answers null for anything
 * else. Categories can share a URL path; the one with a rule is meant.
 */
async function findRulePath(ctx: ToolContext, admin: AdminScope, input: string): Promise<string> {
  const wanted = trimSlashes(input);
  const { data } = await queryAdmin(ctx, admin, CATEGORY_RULES_DOCUMENT, {}, { cache: false });
  const hits = (data.categoryRules?.categoryRules ?? []).filter(
    (c): c is RawCategoryRule => c !== null && (c.path === wanted || c.urlPath === wanted),
  );
  if (hits.length === 0)
    throw new LbError(ErrorCode.NotFound, `No category has that path in scope "${admin.name}".`, {
      hint: 'list_categories shows the URL paths, list_merchandising_rules with kind category the rules.',
    });
  const withRule = hits.filter((c) => c.ruleId !== null && c.ruleId !== '');
  if (withRule.length > 1)
    throw new LbError(ErrorCode.Ambiguous, 'Several categories with a rule share that URL path.', {
      hint: 'Pass the path that list_merchandising_rules with kind category shows for the rule you want.',
    });
  const hit = withRule[0] ?? hits[0];
  return hit?.path || wanted;
}

export const getMerchandisingRule: ToolDefinition = defineTool({
  name: 'get_merchandising_rule',
  title: 'Get a merchandising rule',
  description:
    'Get one merchandising rule in full, by search rule id or category path: conditions, SKU actions with slots, timeframe, status and ranking boost. Use list_merchandising_rules to find ids and paths. Not paged.',
  kind: 'read',
  group: 'admin',
  // queryRules (the service has no single-rule query), or categoryRules to find the path and one categoryRuleDetail.
  cost: 2,
  inputSchema: getInput,
  async handler(args, ctx) {
    const scope = resolveScope(ctx, args);
    const admin = requireAdminScope(scope, 'get_merchandising_rule');
    if ((args.id === undefined) === (args.category_path === undefined)) {
      throw new LbError(ErrorCode.InputInvalid, 'Pass exactly one of id and category_path.', {
        hint: 'id reads a search rule, category_path a category rule. list_merchandising_rules shows both.',
      });
    }
    let rule: MerchRule | undefined;
    if (args.id !== undefined) {
      rule = (await readSearchRules(ctx, admin)).find((r) => r.id === args.id);
      if (rule === undefined)
        throw new LbError(ErrorCode.NotFound, `No search rule with that id in scope "${scope.name}".`, {
          hint: 'list_merchandising_rules shows the ids. Category rules are read with category_path.',
        });
    } else {
      const { data } = await queryAdmin(
        ctx,
        admin,
        CATEGORY_RULE_DETAIL_DOCUMENT,
        { path: await findRulePath(ctx, admin, args.category_path as string) },
        { cache: false },
      );
      if (data.categoryRuleDetail === null)
        throw new LbError(ErrorCode.NotFound, `No category rule for that path in scope "${scope.name}".`, {
          hint: 'list_merchandising_rules with kind category shows the paths.',
        });
      rule = categoryRule(data.categoryRuleDetail, true);
    }
    const links = adminPageLinks(scope, [rule.kind === 'search' ? 'search-rules' : 'category-rules']);
    const notes = [rule.kind === 'search' ? SCHEDULE_NOTE : CATEGORY_NOTE, ...links.notes];
    return shapeResult(ctx, {
      summary: `${rule.kind} rule found in scope "${scope.name}": status ${rule.status}, ${rule.conditions.length} condition(s), ${rule.actions.length} action(s).`,
      notes,
      format: args.format,
      blocks: [
        { source: 'rule', rows: [ruleRow(rule)], columns: RULE_COLUMNS, format: 'json' },
        ...(rule.conditions.length > 0
          ? [{ source: 'conditions', rows: rule.conditions, columns: ['type', 'value'] }]
          : []),
        ...(rule.actions.length > 0
          ? [
              {
                source: 'actions',
                rows: rule.actions,
                columns: ['type', 'sku', 'slot', 'targetType', 'notes'],
              },
            ]
          : []),
      ],
      structured: {
        scope: describeScope(scope),
        items: [withAdminLink(scope, 'search-rules', rule.kind === 'search' ? rule.id : undefined, rule)],
        ...linksField(links.structured),
      },
    });
  },
});
