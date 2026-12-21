// SPDX-License-Identifier: Apache-2.0
// One way of judging a merchandising rule, shared by list_merchandising_rules, explain_query_rules and
// diagnose_product_visibility (ADR-0020): time, phrase matching and SKU comparison live here and nowhere else, so
// the three tools cannot disagree. All of it is our approximation of the search service; every case it cannot decide
// is `unknown`, never "applies". Text it handles (names, condition values, SKUs) is upstream text: callers put it in
// data blocks only.
import type { MerchRule, RuleCondition, ScheduleState } from './merchandising-rules.ts';

// ---------------------------------------------------------------- time

const DAY_MS = 86_400_000;
const TIME_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|[+-]\d{2}(?::?\d{2})?)?)?$/i;

export interface ParsedTime {
  /** Milliseconds since the epoch. */
  readonly ms: number;
  /** True for a bare `YYYY-MM-DD`. */
  readonly dateOnly: boolean;
}

/**
 * Parses `YYYY-MM-DD` or `YYYY-MM-DD[T ]HH:MM[:SS[.fff]][Z|+HH[:MM]]`. A value without a zone is UTC on every runtime
 * (`Date.parse` would read it as local time on Node and as UTC elsewhere). Anything else is not a time: `undefined`.
 */
export function parseRuleTime(text: string): ParsedTime | undefined {
  const m = TIME_RE.exec(text.trim());
  if (m === null) return undefined;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const dateOnly = m[4] === undefined;
  const [h, mi, s] = [Number(m[4] ?? 0), Number(m[5] ?? 0), Number(m[6] ?? 0)];
  const fraction = m[7] === undefined ? 0 : Number(`0.${m[7]}`) * 1000;
  if (mo < 1 || mo > 12 || d < 1 || h > 23 || mi > 59 || s > 59) return undefined;
  const base = Date.UTC(y, mo - 1, d, h, mi, s, Math.floor(fraction));
  if (new Date(base).getUTCDate() !== d) return undefined; // 31 February and the like
  let offset = 0;
  const zone = m[8];
  if (zone !== undefined && zone.toUpperCase() !== 'Z') {
    const digits = zone.slice(1).replace(':', '');
    const minutes = Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2) || 0);
    if (Number(digits.slice(0, 2)) > 23 || Number(digits.slice(2) || 0) > 59) return undefined;
    offset = (zone.startsWith('-') ? -1 : 1) * minutes * 60_000;
  }
  return { ms: base - offset, dateOnly };
}

/**
 * Where `now` falls in a rule's timeframe: the one in-force function. The start is inclusive; the end is inclusive
 * too, and a date-only end covers the whole of that day (UTC). An empty side is open; a side that cannot be parsed
 * makes the whole timeframe `unknown`.
 */
export function scheduleState(
  timeframe: { readonly start?: string | null; readonly end?: string | null } | null | undefined,
  now: number,
): ScheduleState {
  const startText = timeframe?.start?.trim();
  const endText = timeframe?.end?.trim();
  if (!startText && !endText) return 'always';
  const start = startText ? parseRuleTime(startText) : undefined;
  const end = endText ? parseRuleTime(endText) : undefined;
  if ((startText && start === undefined) || (endText && end === undefined)) return 'unknown';
  if (start !== undefined && now < start.ms) return 'before_start';
  if (end !== undefined && now > (end.dateOnly ? end.ms + DAY_MS - 1 : end.ms)) return 'ended';
  return 'in_window';
}

// ---------------------------------------------------------------- text

/** Case-insensitive, NFKC, trimmed, inner whitespace collapsed. The service's exact normalisation is to-verify. */
export const normalisePhrase = (s: string): string =>
  s.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ');

/** Two SKUs are the same when they match after the same normalisation. */
export const sameSku = (a: string, b: string): boolean => normalisePhrase(a) === normalisePhrase(b);

// ---------------------------------------------------------------- matching

export type Tri = 'yes' | 'no' | 'unknown';

/** A condition with an empty value (after trimming), or of a type we do not know, cannot be decided. */
export function matchCondition(c: RuleCondition, phrase: string): Tri {
  const v = normalisePhrase(c.value);
  if (v === '') return 'unknown';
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

export type Verdict =
  { kind: 'applies' } | { kind: 'unknown'; reason: string } | { kind: 'excluded'; reason: string };

/**
 * Decides what a search rule does for a phrase now (already normalised with `normalisePhrase`; `undefined` when the
 * caller has none). Only active, in-window, matching, non-preview, non-default search rules apply.
 */
export function judgeRule(rule: MerchRule, phrase: string | undefined): Verdict {
  if (rule.status === 'inactive') return { kind: 'excluded', reason: 'inactive' };
  if (rule.status === 'unknown') return { kind: 'unknown', reason: 'status not recognised' };
  if (rule.schedule === 'before_start') return { kind: 'excluded', reason: 'not started yet' };
  if (rule.schedule === 'ended') return { kind: 'excluded', reason: 'schedule ended' };
  if (rule.ruleType === 'DEFAULT_RULE')
    return { kind: 'unknown', reason: 'default rule: how it combines with other rules is not documented' };
  if (phrase === undefined) {
    return rule.conditions.length === 0
      ? { kind: 'unknown', reason: 'conditions cannot be evaluated' }
      : { kind: 'excluded', reason: 'has phrase conditions and no phrase was given' };
  }
  const match = matchRule(rule, phrase);
  if (match === 'no') return { kind: 'excluded', reason: 'conditions do not match the phrase' };
  if (rule.schedule === 'unknown') return { kind: 'unknown', reason: 'timeframe could not be parsed' };
  if (match === 'unknown') return { kind: 'unknown', reason: 'conditions cannot be evaluated' };
  if (rule.preview === true)
    return { kind: 'unknown', reason: 'preview rule: not known to affect live search' };
  return { kind: 'applies' };
}
