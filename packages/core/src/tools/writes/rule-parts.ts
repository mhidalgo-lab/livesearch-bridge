// SPDX-License-Identifier: Apache-2.0
// What search rules and category rules share when they are written (P8-07): the action list, its checks, and the
// preview of today's live results. SKUs and results are upstream text: they go into preview rows only, never into a
// warning, a note or an error message.
import { z } from 'zod';
import type { ToolContext } from '../../context.ts';
import { ErrorCode, LbError } from '../../errors.ts';
import type { SearchClauseInput } from '../../livesearch/documents.ts';
import { productRow } from '../../livesearch/normalize.ts';
import type { AdminScope } from '../../livesearch/scope.ts';
import type { ChangePreview, WriteItem } from '../../writes/types.ts';
import { sameSku } from '../admin/rule-judge.ts';
import { runProductSearch } from '../search/run.ts';
import { writeText } from './args.ts';

export const MAX_ACTIONS = 50;
export const PREVIEW_ROWS = 20;

export const invalid = (message: string, hint?: string): LbError =>
  new LbError(ErrorCode.InputInvalid, message, hint === undefined ? {} : { hint });

const actionSchema: z.ZodObject<{
  type: z.ZodEnum<{ pin: 'pin'; boost: 'boost'; bury: 'bury'; hide: 'hide' }>;
  sku: z.ZodString;
  position: z.ZodOptional<z.ZodNumber>;
}> = z.object({
  type: z.enum(['pin', 'boost', 'bury', 'hide']),
  sku: writeText(128),
  position: z.number().int().min(1).max(100).optional().describe('pin only, 1 = first.'),
});

export const actionsArg = (what: string): z.ZodArray<typeof actionSchema> =>
  z.array(actionSchema).max(MAX_ACTIONS).describe(what);

export interface ActionArg {
  readonly type: 'pin' | 'boost' | 'bury' | 'hide';
  readonly sku: string;
  readonly position?: number | undefined;
}

/** One action on one SKU, as the service takes and returns it. Fields we do not set are passed through. */
export type RuleEvent = Readonly<Record<string, unknown>>;

export const eventsOf = (item: WriteItem | null): readonly RuleEvent[] =>
  (item?.['events'] as RuleEvent[] | undefined) ?? [];
export const skuOf = (e: RuleEvent): string => String(e['targetValue'] ?? '');
const actionOf = (e: RuleEvent): Record<string, unknown> =>
  (e['action'] as Record<string, unknown> | undefined) ?? {};

export function checkActions(actions: readonly ActionArg[]): void {
  const positions = new Set<number>();
  for (const [i, a] of actions.entries()) {
    if (actions.slice(0, i).some((b) => sameSku(a.sku, b.sku)))
      throw invalid('The same SKU has two actions; give each SKU one.');
    if (a.type !== 'pin') {
      if (a.position !== undefined) throw invalid('position is only for pin actions.');
      continue;
    }
    if (a.position === undefined) throw invalid('A pin needs a position (1 = first).');
    if (positions.has(a.position)) throw invalid('Two SKUs are pinned at the same position.');
    positions.add(a.position);
  }
}

/** The event for an action. An event the SKU already had keeps its other fields and its exact SKU text. */
export function toEvent(action: ActionArg, old: RuleEvent | undefined): RuleEvent {
  return {
    ...old,
    action: {
      type: action.type.toUpperCase(),
      ...(action.position === undefined ? {} : { slot: action.position }),
    },
    targetType: 'SKU',
    targetValue: old === undefined ? action.sku : skuOf(old),
  };
}

/** `actions` set on top of `events`: the same SKU is replaced where it stands, new ones are added at the end. */
export function mergeEvents(
  events: readonly RuleEvent[],
  actions: readonly ActionArg[],
  removeSkus: readonly string[],
): RuleEvent[] {
  if (removeSkus.some((s) => actions.some((a) => sameSku(a.sku, s))))
    throw invalid('The same SKU is in actions and remove_skus.');
  const missing = removeSkus.filter((s) => !events.some((e) => sameSku(skuOf(e), s)));
  if (missing.length > 0)
    throw invalid(
      `${missing.length} of the SKUs to remove have no action in this rule.`,
      'get_merchandising_rule shows the current actions.',
    );
  const left = [...actions];
  const out: RuleEvent[] = [];
  for (const e of events) {
    if (removeSkus.some((s) => sameSku(skuOf(e), s))) continue;
    if (!actions.some((a) => sameSku(a.sku, skuOf(e)))) {
      out.push(e);
      continue;
    }
    const at = left.findIndex((a) => sameSku(a.sku, skuOf(e)));
    // A second event of a SKU that was just set goes away with the first.
    if (at >= 0) out.push(toEvent(left.splice(at, 1)[0] as ActionArg, e));
  }
  out.push(...left.map((a) => toEvent(a, undefined)));
  // Only a clash the caller causes is refused; one that was already there is theirs to leave.
  for (const a of actions) {
    if (a.position === undefined) continue;
    const taken = out.filter((e) => actionOf(e)['type'] === 'PIN' && actionOf(e)['slot'] === a.position);
    if (taken.length > 1)
      throw invalid(
        'Another SKU is already pinned at that position in this rule.',
        'Move or remove that pin in the same call.',
      );
  }
  if (out.length > Math.max(MAX_ACTIONS, events.length))
    throw invalid(`A rule can have at most ${MAX_ACTIONS} actions here.`);
  return out;
}

// ---------------------------------------------------------------- preview

function effectText(events: readonly RuleEvent[], sku: string): string {
  return events
    .filter((e) => sameSku(skuOf(e), sku))
    .map((e) => {
      const { type, slot } = actionOf(e);
      const at = typeof slot === 'number' && slot > 0 ? ` at position ${slot}` : '';
      return `${String(type).toLowerCase()}${type === 'PIN' ? at : ''}`;
    })
    .join(', ');
}

/** What the change does to one SKU. `now`: the actions in force before it; `then`: after it. */
function effect(now: readonly RuleEvent[], then: readonly RuleEvent[], sku: string): string {
  const before = effectText(now, sku);
  const after = effectText(then, sku);
  if (before === after) return after;
  if (before === '') return after;
  if (after === '') return `no longer: ${before}`;
  return `${after} (was: ${before})`;
}

export interface Lookup {
  /** The phrase or category path, as the preview row shows it. */
  readonly label: string;
  readonly phrase: string;
  readonly filter: SearchClauseInput[];
  readonly sort: Array<{ attribute: string; direction: 'ASC' | 'DESC' }>;
}

/**
 * Today's first results for each lookup, with what the rule does to each SKU. One search per lookup. A search that
 * fails leaves a note and does not stop the proposal.
 */
export async function livePreview(
  ctx: ToolContext,
  scope: AdminScope,
  lookups: readonly Lookup[],
  now: readonly RuleEvent[],
  then: readonly RuleEvent[],
): Promise<{ preview?: ChangePreview; notes: string[] }> {
  const acted: string[] = [];
  for (const e of [...then, ...now]) if (!acted.some((s) => sameSku(s, skuOf(e)))) acted.push(skuOf(e));
  const rows: Array<Record<string, string | number>> = [];
  let failed = 0;
  for (const lookup of lookups) {
    try {
      const { data } = await runProductSearch(ctx, scope, {
        phrase: lookup.phrase,
        filter: lookup.filter,
        sort: lookup.sort,
        current_page: 1,
        page_size: PREVIEW_ROWS,
      });
      const items = data.productSearch?.items;
      if (!Array.isArray(items)) throw new Error('no result list');
      const skus = items.map((item, i) => productRow(item, i + 1, false).sku ?? '');
      for (const [i, sku] of skus.entries())
        rows.push({ search: lookup.label, position: i + 1, sku, effect: effect(now, then, sku) });
      for (const sku of acted)
        if (!skus.some((s) => sameSku(s, sku)))
          rows.push({
            search: lookup.label,
            position: `not in the first ${PREVIEW_ROWS}`,
            sku,
            effect: effect(now, then, sku),
          });
    } catch {
      failed++;
    }
  }
  const notes =
    failed === 0
      ? []
      : [`The preview of live results is missing for ${failed} search(es): the search could not be run.`];
  if (rows.length === 0) return { notes };
  notes.push(
    "The preview shows today's live results. The service does the ranking, so the order after the change is not predicted.",
  );
  return {
    preview: { title: 'live results today', columns: ['search', 'position', 'sku', 'effect'], rows },
    notes,
  };
}
