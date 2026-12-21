// SPDX-License-Identifier: Apache-2.0
// Merchandising rules that act on one SKU, for `diagnose_product_visibility` (P7-10). It reads the same rule model and
// uses the same judging as explain_query_rules (`rule-judge.ts`), so the two tools cannot disagree: a rule that
// explain_query_rules calls unknown (default rule, preview rule, unreadable timeframe, empty or unknown condition)
// is reported here as uncertain, never as applying. It is an approximation of what the search service does; the
// diagnosis says so. Rule names are upstream text: callers put them in data blocks only.
import type { ToolContext } from '../../context.ts';
import { requireAdminScope, type StoreScope } from '../../livesearch/scope.ts';
import { type MerchRule, readSearchRules } from './merchandising-rules.ts';
import { judgeRule, normalisePhrase, sameSku } from './rule-judge.ts';

export type RuleAction = 'HIDE' | 'BURY' | 'PIN' | 'BOOST';
const ACTIONS: ReadonlySet<string> = new Set(['HIDE', 'BURY', 'PIN', 'BOOST']);

export interface RuleHit {
  readonly rule: string;
  readonly action: RuleAction;
  readonly slot: number | null;
}

export interface UncertainHit extends RuleHit {
  /** Why the rule could not be judged, in our words. */
  readonly reason: string;
}

export interface RulesForSku {
  /** Rules judged to apply, with an action on the SKU. */
  readonly hits: RuleHit[];
  /** Rules with an action on the SKU that could not be judged either way. */
  readonly uncertain: UncertainHit[];
  /** Search rules not ruled out (applying or unknown) that were looked at. */
  readonly activeRules: number;
}

/** The actions of one rule on the SKU, as hits. */
function actionsOn(rule: MerchRule, sku: string): RuleHit[] {
  const out: RuleHit[] = [];
  for (const a of rule.actions) {
    if (a.targetType !== 'SKU' || !sameSku(a.sku, sku) || !ACTIONS.has(a.type)) continue;
    out.push({ rule: rule.name, action: a.type as RuleAction, slot: a.slot ?? null });
  }
  return out;
}

/**
 * What the search rules do to `sku` for `phrase`. One admin request. Without a phrase, rules with phrase conditions
 * are left out (the caller says so).
 */
export async function readRulesForSku(
  ctx: ToolContext,
  scope: StoreScope,
  sku: string,
  phrase: string | undefined,
): Promise<RulesForSku> {
  const rules = await readSearchRules(ctx, requireAdminScope(scope, 'diagnose_product_visibility'));
  const normalised = phrase === undefined ? undefined : normalisePhrase(phrase);
  const hits: RuleHit[] = [];
  const uncertain: UncertainHit[] = [];
  let activeRules = 0;
  for (const rule of rules) {
    const verdict = judgeRule(rule, normalised);
    if (verdict.kind === 'excluded') continue;
    activeRules++;
    const acts = actionsOn(rule, sku);
    if (verdict.kind === 'applies') hits.push(...acts);
    else uncertain.push(...acts.map((a) => ({ ...a, reason: verdict.reason })));
  }
  return { hits, uncertain, activeRules };
}
