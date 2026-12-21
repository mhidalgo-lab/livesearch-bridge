// SPDX-License-Identifier: Apache-2.0
// explain_query_rules (ADR-0020, P7-05): which search rules and synonym groups a phrase triggers, set beside the live
// result list. Our matching is an approximation of the service's (see NOTES); upstream text (rule names, condition
// values, SKUs, synonym terms) stays inside data blocks (ADR-0008).
import { z } from 'zod';
import { queryAdmin } from '../../graphql/admin-client.ts';
import { defineDocument } from '../../graphql/document.ts';
import { toClauses, toSort } from '../../livesearch/filters.ts';
import { productRow } from '../../livesearch/normalize.ts';
import { describeScope, requireAdminScope } from '../../livesearch/scope.ts';
import { shapeResult } from '../../output/result.ts';
import { defineTool, type ToolDefinition } from '../../tool.ts';
import { formatArg, limitArg, resolveScope, scopeArg, skuArg } from '../common.ts';
import { runProductSearch } from '../search/run.ts';
import { adminPageLinks, linksField, withAdminLink } from './links.ts';
import {
  actionText,
  conditionsText,
  type MerchRule,
  type RuleCondition,
  rankingText,
  readSearchRules,
} from './merchandising-rules.ts';

interface SynonymsData {
  synonyms: {
    synonymsGroups: Array<{
      id: string;
      type: string | null;
      anchor: string | null;
      terms: string[] | null;
    } | null> | null;
  } | null;
}

/** Own document (a distinct name from list_synonyms'): the whole synonym list, no arguments. */
const EXPLAIN_SYNONYMS_DOCUMENT = defineDocument<SynonymsData, Record<string, never>>(
  'query LbAdminExplainSynonyms { synonyms { synonymsGroups { id type anchor terms } } }',
  { api: 'admin' },
);

/** Case-insensitive, trimmed, inner whitespace collapsed. The service's exact normalisation is to-verify. */
export const normalisePhrase = (s: string): string =>
  s.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ');

type Tri = 'yes' | 'no' | 'unknown';

function matchCondition(c: RuleCondition, phrase: string): Tri {
  const v = normalisePhrase(c.value);
  switch (c.type) {
    case 'EQUALS':
      return phrase === v ? 'yes' : 'no';
    case 'CONTAINS':
      return phrase.includes(v) ? 'yes' : 'no';
    case 'STARTS_WITH':
      return phrase.startsWith(v) ? 'yes' : 'no';
    case 'ENDS_WITH':
      return phrase.endsWith(v) ? 'yes' : 'no';
    default:
      return 'unknown';
  }
}

/** AND needs every condition, OR any; an unrecognised join or condition type, or no condition, is unknown. */
export function matchRule(rule: MerchRule, phrase: string): Tri {
  if (rule.conditions.length === 0) return 'unknown';
  const results = rule.conditions.map((c) => matchCondition(c, phrase));
  if (
    rule.join === 'AND' ||
    (rule.join === undefined && results.length === 1) ||
    rule.conditions.length === 1
  ) {
    if (results.includes('no')) return 'no';
    return results.includes('unknown') ? 'unknown' : 'yes';
  }
  if (rule.join === 'OR') {
    if (results.includes('yes')) return 'yes';
    return results.includes('unknown') ? 'unknown' : 'no';
  }
  return results.every((r) => r === 'no') ? 'no' : 'unknown';
}

type Verdict =
  { kind: 'applies' } | { kind: 'unknown'; reason: string } | { kind: 'excluded'; reason: string };

/** Decides what a rule does for a phrase now. Only active, in-window, matching, non-preview search rules apply. */
export function judgeRule(rule: MerchRule, phrase: string): Verdict {
  if (rule.ruleType === 'DEFAULT_RULE')
    return { kind: 'unknown', reason: 'default rule: how it combines with other rules is not documented' };
  if (rule.status === 'inactive') return { kind: 'excluded', reason: 'inactive' };
  if (rule.status === 'unknown') return { kind: 'unknown', reason: 'status not recognised' };
  if (rule.schedule === 'before_start') return { kind: 'excluded', reason: 'not started yet' };
  if (rule.schedule === 'ended') return { kind: 'excluded', reason: 'schedule ended' };
  const match = matchRule(rule, phrase);
  if (match === 'no') return { kind: 'excluded', reason: 'conditions do not match the phrase' };
  if (rule.schedule === 'unknown') return { kind: 'unknown', reason: 'timeframe could not be parsed' };
  if (match === 'unknown') return { kind: 'unknown', reason: 'conditions cannot be evaluated' };
  if (rule.preview === true)
    return { kind: 'unknown', reason: 'preview rule: not known to affect live search' };
  return { kind: 'applies' };
}

const NOTES = [
  "Rule matching is our approximation, not the service's own: conditions (equals, contains, starts with, ends with) are compared with the phrase ignoring case, after trimming and collapsing spaces; AND needs every condition, OR any. The service's exact normalisation (stemming, synonyms, accents) is to-verify.",
  "Only active rules whose timeframe covers now (this server's clock) are treated as applying. Default rules, preview rules, rules with an unrecognised status, timeframe, condition or join, and rules without conditions are reported as unknown, never as applying.",
  'Synonym groups are context only: they show what else the phrase is treated as; the matching of rule conditions above does not expand them.',
];

const input = z.object({
  phrase: z.string().min(1).max(256).describe('The shopper phrase to explain (e.g. "lamp").'),
  skus: z
    .array(skuArg)
    .min(1)
    .max(20)
    .optional()
    .describe(
      'Focus on these SKUs (e.g. ["GLOW-OK"]): also reports SKUs no rule acts on. Default: every SKU a rule acts on.',
    ),
  scope: scopeArg,
  limit: limitArg(100, 50).describe('How many live results to read for ranks (1-100, default 50).'),
  format: formatArg,
});

const sameSku = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();

export const explainQueryRules: ToolDefinition = defineTool({
  name: 'explain_query_rules',
  title: 'Explain query rules for a phrase',
  description:
    'Explain why a SKU ranks first, is pinned, buried, boosted or hidden when shoppers search a phrase: the active search rules and synonym groups it triggers, set beside live result ranks, with SKUs targeted but absent. An approximation; unknown cases are flagged. Use list_merchandising_rules to browse rules. 3 requests (rules, synonyms, one live search). Not paged.',
  kind: 'read',
  group: 'admin',
  // queryRules (1) + synonyms (1) + one productSearch (1).
  cost: 3,
  inputSchema: input,
  async handler(args, ctx) {
    const scope = resolveScope(ctx, args);
    const admin = requireAdminScope(scope, 'explain_query_rules');
    const phrase = normalisePhrase(args.phrase);

    const rules = await readSearchRules(ctx, admin);
    const { data: synData } = await queryAdmin(ctx, admin, EXPLAIN_SYNONYMS_DOCUMENT, {}, { cache: false });
    const { data: searchData } = await runProductSearch(ctx, admin, {
      phrase: args.phrase.trim(),
      filter: toClauses([]),
      sort: toSort([]),
      current_page: 1,
      page_size: Math.min(args.limit, ctx.limits.maxRows),
    });

    // Live ranks (1-based positions in the live result list).
    const result = searchData.productSearch;
    const live = (result?.items ?? []).map((item, i) => productRow(item, i + 1, false));
    const rankOf = (sku: string): number | undefined =>
      live.find((r) => r.sku !== undefined && sameSku(r.sku, sku))?.position;
    const total = typeof result?.total_count === 'number' ? result.total_count : undefined;

    // Rules.
    const verdicts = rules.map((rule) => ({ rule, verdict: judgeRule(rule, phrase) }));
    const excluded = verdicts.filter((v) => v.verdict.kind === 'excluded');
    const relevant = verdicts.filter((v) => v.verdict.kind !== 'excluded');
    const ruleRows = relevant.map(({ rule, verdict }) => ({
      id: rule.id,
      name: rule.name,
      verdict: verdict.kind,
      reason: verdict.kind === 'applies' ? '' : (verdict as { reason: string }).reason,
      conditions: conditionsText(rule),
      ranking: rankingText(rule),
      actions: rule.actions.map(actionText).join('; '),
    }));

    // SKU effects.
    const focus = args.skus;
    const effectRows: Array<Record<string, string | number>> = [];
    const effectItems: Array<Record<string, unknown>> = [];
    for (const { rule, verdict } of relevant) {
      for (const a of rule.actions) {
        if (focus !== undefined && !focus.some((s) => sameSku(s, a.sku))) continue;
        const rank = rankOf(a.sku);
        const observation =
          rank === undefined
            ? `not in the first ${live.length} live results${total === undefined ? '' : ` of ${total}`}`
            : a.type === 'HIDE'
              ? `present at rank ${rank}: the hide is not visible in the live results`
              : `rank ${rank}`;
        effectRows.push({
          sku: a.sku,
          action: a.type.toLowerCase(),
          slot: a.slot ?? '',
          rule: rule.id,
          certainty: verdict.kind === 'applies' ? 'applies' : 'unknown',
          liveRank: rank ?? 'absent',
          observation,
        });
        effectItems.push({
          sku: a.sku,
          action: a.type,
          ...(a.slot === undefined ? {} : { slot: a.slot }),
          ruleId: rule.id,
          certainty: verdict.kind === 'applies' ? 'applies' : 'unknown',
          ...(rank === undefined ? { inLiveResults: false } : { inLiveResults: true, liveRank: rank }),
        });
      }
    }
    for (const sku of focus ?? []) {
      if (effectItems.some((e) => sameSku(String(e['sku']), sku))) continue;
      const rank = rankOf(sku);
      effectRows.push({
        sku,
        action: '',
        slot: '',
        rule: '',
        certainty: 'none',
        liveRank: rank ?? 'absent',
        observation:
          rank === undefined
            ? `no rule acts on it; not in the first ${live.length} live results`
            : `no rule acts on it; rank ${rank}`,
      });
      effectItems.push({
        sku,
        certainty: 'none',
        ...(rank === undefined ? { inLiveResults: false } : { inLiveResults: true, liveRank: rank }),
      });
    }

    // Synonyms triggered by the phrase.
    const groups = (synData.synonyms?.synonymsGroups ?? []).filter(
      (g): g is NonNullable<typeof g> => g !== null,
    );
    const synonymRows: Array<Record<string, string>> = [];
    for (const g of groups) {
      const terms = g.terms ?? [];
      const oneWay = g.anchor !== null && g.anchor !== '';
      if (oneWay && normalisePhrase(g.anchor ?? '') === phrase) {
        synonymRows.push({
          id: g.id,
          kind: 'one_way',
          anchor: g.anchor ?? '',
          terms: terms.join(', '),
          why: 'phrase equals the anchor',
        });
      } else if (!oneWay && terms.some((t) => normalisePhrase(t) === phrase)) {
        synonymRows.push({
          id: g.id,
          kind: 'equivalent',
          anchor: '',
          terms: terms.join(', '),
          why: 'phrase equals a term',
        });
      }
    }

    const notes = [...NOTES];
    if (excluded.length > 0)
      notes.push(
        `${excluded.length} of ${rules.length} search rule(s) were left out as inactive, out of schedule or not matching the phrase.`,
      );
    if (rules.length === 0) notes.push('No search rules are configured for this store view.');
    if (relevant.length > 0 && relevant.every((v) => v.rule.actions.length === 0))
      notes.push('The matching rules have no SKU actions (they may only change ranking).');
    if (total !== undefined && total > live.length)
      notes.push(
        `Only the first ${live.length} of ${total} live results were read; a SKU beyond that is reported as not in the live results. Raise limit (up to 100) to look further.`,
      );
    if (effectItems.some((e) => e['action'] === 'PIN' || e['action'] === 'BURY'))
      notes.push(
        'Slot numbering of pin actions (0- or 1-based) is not documented: compare slot and rank with care.',
      );
    const links = adminPageLinks(scope, ['search-rules', 'synonyms']);
    notes.push(...links.notes);
    const applying = verdicts.filter((v) => v.verdict.kind === 'applies').length;
    const unknown = verdicts.filter((v) => v.verdict.kind === 'unknown').length;

    return shapeResult(ctx, {
      summary: `In scope "${scope.name}": ${applying} rule(s) apply and ${unknown} could not be judged; ${synonymRows.length} synonym group(s) triggered; ${live.length} live result(s) read.`,
      notes,
      format: args.format,
      blocks: [
        {
          source: 'rules for the phrase',
          rows: ruleRows,
          columns: ['id', 'name', 'verdict', 'reason', 'conditions', 'ranking', 'actions'],
        },
        {
          source: 'affected SKUs',
          rows: effectRows,
          columns: ['sku', 'action', 'slot', 'rule', 'certainty', 'liveRank', 'observation'],
        },
        {
          source: 'synonym groups triggered',
          rows: synonymRows,
          columns: ['id', 'kind', 'anchor', 'terms', 'why'],
        },
      ],
      structured: {
        scope: describeScope(scope),
        ...(total === undefined ? {} : { liveTotalCount: total }),
        liveResultsRead: live.length,
        rules: relevant.map(({ rule, verdict }) =>
          withAdminLink(scope, 'search-rules', rule.id, {
            id: rule.id,
            name: rule.name,
            verdict: verdict.kind,
            ...(verdict.kind === 'applies' ? {} : { reason: (verdict as { reason: string }).reason }),
            actions: rule.actions,
          }),
        ),
        ...linksField(links.structured),
        items: effectItems,
        synonyms: synonymRows,
      },
    });
  },
});
