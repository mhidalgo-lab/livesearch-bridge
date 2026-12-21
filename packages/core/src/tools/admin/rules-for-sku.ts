// SPDX-License-Identifier: Apache-2.0
// Merchandising rules that act on one SKU, for `diagnose_product_visibility` (P7-10). A deliberately small reading of
// the rule model: only ACTIVE rules in force now, phrase conditions of type EQUALS, CONTAINS, STARTS_WITH and
// ENDS_WITH compared ignoring case, joined with AND or OR. It is an approximation of what the search service does
// (it does not know the service's own text normalisation or synonyms), and the diagnosis says so. Rule names and
// condition values are upstream text: callers put them in data blocks only.
import type { ToolContext } from '../../context.ts';
import { queryAdmin } from '../../graphql/admin-client.ts';
import { defineDocument } from '../../graphql/document.ts';
import type { StoreScope } from '../../livesearch/scope.ts';

interface RulesData {
  queryRules: {
    queryRules: Array<{
      id: string | null;
      name: string | null;
      status: string | null;
      ruleType: string | null;
      timeframe: { start: string | null; end: string | null } | null;
      queryConditionGroup: {
        joinOperator: string | null;
        queryConditions: Array<{ type: string | null; value: string | null } | null> | null;
      } | null;
      events: Array<{
        action: { type: string | null; slot: number | null } | null;
        targetType: string | null;
        targetValue: string | null;
      } | null> | null;
    } | null> | null;
  } | null;
}

const RULES_DOCUMENT = defineDocument<RulesData, Record<string, never>>(
  'query LbAdminHidingRules { queryRules { queryRules { id name status ruleType timeframe { start end } queryConditionGroup { joinOperator queryConditions { type value } } events { action { type slot } targetType targetValue } } } }',
  { api: 'admin' },
);

export type RuleAction = 'HIDE' | 'BURY' | 'PIN' | 'BOOST';
const ACTIONS: ReadonlySet<string> = new Set(['HIDE', 'BURY', 'PIN', 'BOOST']);

export interface RuleHit {
  readonly rule: string;
  readonly action: RuleAction;
  readonly slot: number | null;
}

export interface RulesForSku {
  readonly hits: RuleHit[];
  /** ACTIVE rules in force now that were looked at. */
  readonly activeRules: number;
  /** Rules whose timeframe could not be read; they were treated as in force. */
  readonly unreadableTimeframes: number;
}

type Condition = { type: string | null; value: string | null };

/** One phrase condition against a phrase, ignoring case and surrounding space. Unknown types never match. */
export function conditionMatches(condition: Condition, phrase: string): boolean {
  const want = (condition.value ?? '').trim().toLowerCase();
  const have = phrase.trim().toLowerCase();
  switch (condition.type) {
    case 'EQUALS':
      return have === want;
    case 'CONTAINS':
      return have.includes(want);
    case 'STARTS_WITH':
      return have.startsWith(want);
    case 'ENDS_WITH':
      return have.endsWith(want);
    default:
      return false;
  }
}

function inForce(
  timeframe: { start: string | null; end: string | null } | null,
  now: number,
): boolean | 'unreadable' {
  if (timeframe === null) return true;
  const start = timeframe.start === null || timeframe.start === '' ? undefined : Date.parse(timeframe.start);
  const end = timeframe.end === null || timeframe.end === '' ? undefined : Date.parse(timeframe.end);
  if (Number.isNaN(start) || Number.isNaN(end)) return 'unreadable';
  return (start === undefined || start <= now) && (end === undefined || now < end);
}

/**
 * Rules in force now whose phrase conditions match `phrase` and that have an event targeting `sku`. One admin
 * request. Without a phrase only default rules (no phrase condition by type) are considered.
 */
export async function readRulesForSku(
  ctx: ToolContext,
  scope: StoreScope,
  sku: string,
  phrase: string | undefined,
): Promise<RulesForSku> {
  const { data } = await queryAdmin(ctx, scope, RULES_DOCUMENT, {}, { cache: false });
  const now = ctx.clock.now();
  const hits: RuleHit[] = [];
  let activeRules = 0;
  let unreadableTimeframes = 0;
  for (const rule of data.queryRules?.queryRules ?? []) {
    if (rule === null || rule.status !== 'ACTIVE') continue;
    const force = inForce(rule.timeframe, now);
    if (force === false) continue;
    if (force === 'unreadable') unreadableTimeframes++;
    activeRules++;
    const conditions = (rule.queryConditionGroup?.queryConditions ?? []).filter((c) => c !== null);
    let applies: boolean;
    if (conditions.length === 0) applies = rule.ruleType === 'DEFAULT_RULE';
    else if (phrase === undefined) applies = false;
    else if (rule.queryConditionGroup?.joinOperator === 'OR')
      applies = conditions.some((c) => conditionMatches(c, phrase));
    else applies = conditions.every((c) => conditionMatches(c, phrase));
    if (!applies) continue;
    for (const event of rule.events ?? []) {
      const action = event?.action?.type;
      if (event?.targetType !== 'SKU' || event.targetValue !== sku) continue;
      if (typeof action !== 'string' || !ACTIONS.has(action)) continue;
      hits.push({ rule: rule.name ?? '', action: action as RuleAction, slot: event.action?.slot ?? null });
    }
  }
  return { hits, activeRules, unreadableTimeframes };
}
