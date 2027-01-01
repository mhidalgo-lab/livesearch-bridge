// SPDX-License-Identifier: Apache-2.0
// Regression rules (ADR-0022), as a pure function of the last state and one run.
//
// Each rule is a condition of one query. A condition is "broken" or not, and only a change of that is reported:
// `regressed` when it becomes broken, `recovered` when it stops being broken. A query that could not be checked keeps
// its state and reports nothing, so an upstream failure or a refused quota is never a regression or a recovery.
//
// - `min_results`: the query returned fewer results than its `min_results` (default 1, so: zero results).
// - `expected_sku`: an expected SKU is not within its `max_rank` (default 20).
// - `count_change`: the result count differs from the baseline by more than the configured percentage. The baseline is
//   the count of the first run after the queries or rules were set that returned at least one result, and stays fixed.

import type {
  CheckQuery,
  MonitorFinding,
  MonitorRunStatus,
  MonitorTransition,
  QueryOutcome,
} from '@livesearch-bridge/core';
import { z } from 'zod';

export const rulesSchema: z.ZodType<MonitorRules> = z
  .object({
    minResults: z.boolean().default(true),
    expectedSkus: z.boolean().default(true),
    countChangePercent: z.number().int().min(1).max(1000).nullable().default(null),
  })
  .strict();

/** A change of some rules; the others stay as they are. No defaults here: they would turn rules back on. */
export const rulesPatchSchema: z.ZodType<Partial<MonitorRules>> = z.strictObject({
  minResults: z.boolean().optional(),
  expectedSkus: z.boolean().optional(),
  countChangePercent: z.number().int().min(1).max(1000).nullable().optional(),
}) as z.ZodType<Partial<MonitorRules>>;

export interface MonitorRules {
  readonly minResults: boolean;
  readonly expectedSkus: boolean;
  readonly countChangePercent: number | null;
}

export const DEFAULT_RULES: MonitorRules = Object.freeze({
  minResults: true,
  expectedSkus: true,
  countChangePercent: null,
});

export interface QueryState {
  readonly baseline: number | null;
  readonly broken: ReadonlyArray<Omit<MonitorFinding, 'query'>>;
}

/** Whether the monitor still checks what it should (ADR-0029), apart from what it finds. */
export interface Coverage {
  /** Runs in a row that could not check every query. */
  readonly missed: number;
  /** Reported as lost, and not fully checked since. */
  readonly lost: boolean;
}

export interface MonitorState {
  readonly queries: readonly QueryState[];
  /** Missing in a state stored before ADR-0029: nothing missed. */
  readonly coverage?: Coverage;
}

export const FULL_COVERAGE: Coverage = Object.freeze({ missed: 0, lost: false });

/** Runs in a row that may miss something before it is reported: three, or two when they are a day or more apart. */
export const missesAllowed = (intervalMinutes: number): number => (intervalMinutes >= 1440 ? 2 : 3);

export function nextCoverage(
  before: Coverage,
  checkedAll: boolean,
  intervalMinutes: number,
): { readonly coverage: Coverage; readonly change?: 'lost' | 'restored' } {
  if (checkedAll) return { coverage: FULL_COVERAGE, ...(before.lost ? { change: 'restored' as const } : {}) };
  const missed = before.missed + 1;
  const lost = before.lost || missed >= missesAllowed(intervalMinutes);
  return { coverage: { missed, lost }, ...(lost && !before.lost ? { change: 'lost' as const } : {}) };
}

export const EMPTY_STATE: MonitorState = Object.freeze({ queries: [] });

/** One query of a stored run: numbers only, no catalog text. */
export interface StoredQuery {
  readonly status: 'pass' | 'fail' | 'unknown';
  readonly total: number | null;
  readonly ranks: ReadonlyArray<number | null>;
}

export interface Evaluation {
  readonly state: MonitorState;
  readonly status: MonitorRunStatus;
  readonly errorCode: string | null;
  readonly queries: readonly StoredQuery[];
  readonly transitions: readonly MonitorTransition[];
}

const DEFAULT_MAX_RANK = 20;
const keyOf = (f: Omit<MonitorFinding, 'query'>): string => `${f.rule}\n${f.sku ?? ''}`;

export function evaluate(
  previous: MonitorState,
  rules: MonitorRules,
  queries: readonly CheckQuery[],
  outcomes: readonly QueryOutcome[],
  /** Why the run stopped, when nothing came back at all. */
  failure?: string,
): Evaluation {
  const states: QueryState[] = [];
  const stored: StoredQuery[] = [];
  const transitions: MonitorTransition[] = [];
  let known = 0;
  let firstError: string | null = failure ?? null;
  queries.forEach((q, index) => {
    const before = previous.queries[index] ?? { baseline: null, broken: [] };
    const out = outcomes[index];
    const total = out?.total;
    if (out === undefined || total === undefined || out.status === 'unknown' || out.status === 'error') {
      firstError ??= out?.error ?? out?.refused ?? null;
      states.push(before);
      stored.push({ status: 'unknown', total: null, ranks: q.expect_skus.map(() => null) });
      return;
    }
    known++;
    const had = new Map(before.broken.map((f) => [keyOf(f), f]));
    const broken: Array<Omit<MonitorFinding, 'query'>> = [];
    if (rules.minResults && total < (q.min_results ?? 1)) broken.push({ rule: 'min_results' });
    if (rules.expectedSkus) {
      // A window cut below max_rank, or an answer with gaps, cannot show that a SKU is gone: what was known about it stays.
      const cut = (out.window ?? 0) < (q.max_rank ?? DEFAULT_MAX_RANK);
      for (const e of out.expected) {
        const finding = { rule: 'expected_sku' as const, sku: e.sku };
        if (e.rank === null && (cut || e.unknown === true)) {
          const old = had.get(keyOf(finding));
          if (old !== undefined) broken.push(old);
        } else if (!e.ok) broken.push(finding);
      }
    }
    const pct = rules.countChangePercent;
    if (pct !== null && before.baseline !== null) {
      if (Math.abs(total - before.baseline) * 100 > pct * before.baseline)
        broken.push({ rule: 'count_change' });
    }
    const now = new Set(broken.map(keyOf));
    for (const f of broken)
      if (!had.has(keyOf(f))) transitions.push({ query: index, ...f, state: 'regressed' });
    for (const [key, f] of had)
      if (!now.has(key)) transitions.push({ query: index, ...f, state: 'recovered' });
    states.push({ baseline: before.baseline ?? (total > 0 ? total : null), broken });
    stored.push({
      status: broken.length === 0 ? 'pass' : 'fail',
      total,
      ranks: out.expected.map((e) => e.rank),
    });
  });
  const anyBroken = states.some((s) => s.broken.length > 0);
  const status: MonitorRunStatus =
    known === 0 ? 'error' : anyBroken ? 'regressed' : known < queries.length ? 'partial' : 'ok';
  return {
    state: { queries: states },
    status,
    errorCode: known === queries.length ? null : (firstError ?? 'LB_UPSTREAM_ERROR'),
    queries: stored,
    transitions,
  };
}

/** Every broken rule of a state. */
export function findings(state: MonitorState): MonitorFinding[] {
  return state.queries.flatMap((q, query) => q.broken.map((f) => ({ query, ...f })));
}
