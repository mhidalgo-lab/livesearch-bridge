// SPDX-License-Identifier: Apache-2.0
import { z } from 'zod';
import { ErrorCode, LbError } from '../../errors.ts';
import { queryAdmin } from '../../graphql/admin-client.ts';
import { defineDocument } from '../../graphql/document.ts';
import { describeScope, requireAdminScope } from '../../livesearch/scope.ts';
import { shapeResult } from '../../output/result.ts';
import { defineTool, type ToolDefinition } from '../../tool.ts';
import { formatArg, limitArg, resolveScope, scopeArg } from '../common.ts';

type Num = number | string | null;

interface AnalyticsData {
  analytics: {
    summary: {
      uniqueSearches: Num;
      clickThruRate: Num;
      conversionRate: Num;
      zeroResultsRate: Num;
      averageClickPos: Num;
    } | null;
    popularResults: Array<{
      topSku: string | null;
      productName: string | null;
      imageUrl: string | null;
      impressions: Num;
      revenue: Num;
    }> | null;
    zeroResults: Array<{ searchQuery: string | null; count: Num }> | null;
    uniqueSearchResults: Array<{
      searchQuery: string | null;
      refinements: Num;
      count: Num;
    }> | null;
  } | null;
}

interface AnalyticsVars extends Record<string, unknown> {
  types: string[];
  start: string;
  end: string;
}

/**
 * Search analytics for a window. Variable types are assumed from the spike (`[AnalyticsTypes!]!` for the list,
 * `String!` for the dates); the timeframe object is spelled out in the document so only the enum name is a guess.
 */
const ANALYTICS_DOCUMENT = defineDocument<AnalyticsData, AnalyticsVars>(
  'query LbAdminSearchAnalytics($types: [AnalyticsTypes!]!, $start: String!, $end: String!) { analytics(input: { analyticsTypes: $types, timeframeInput: { start: $start, end: $end } }) { summary { uniqueSearches clickThruRate conversionRate zeroResultsRate averageClickPos } popularResults { topSku productName imageUrl impressions revenue } zeroResults { searchQuery count } uniqueSearchResults { searchQuery refinements count } } }',
  { api: 'admin' },
);

const SECTIONS = ['summary', 'popular_results', 'zero_results', 'unique_searches'] as const;
type Section = (typeof SECTIONS)[number];
const ENUM: Record<Section, string> = {
  summary: 'SUMMARY',
  popular_results: 'POPULAR_RESULTS',
  zero_results: 'ZERO_RESULTS',
  unique_searches: 'UNIQUE_SEARCHES',
};

const DAY_MS = 86_400_000;
/** Longest window accepted, in days. */
export const MAX_WINDOW_DAYS = 366;
/** Analytics keep about a year; a window starting before this many days ago gets a warning. */
export const RETENTION_DAYS = 365;
const DEFAULT_WINDOW_DAYS = 30;

const dateArg = (what: string) =>
  z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'a date as YYYY-MM-DD')
    .optional()
    .describe(what);

const input = z.object({
  sections: z
    .array(z.enum(SECTIONS))
    .min(1)
    .max(4)
    .optional()
    .describe(
      'Which parts to return: summary, popular_results, zero_results, unique_searches. Default: all four.',
    ),
  from: dateArg(
    'First day of the window, YYYY-MM-DD (UTC, included), e.g. 2026-11-01. Default: 30 days before today.',
  ),
  to: dateArg(
    'End of the window, YYYY-MM-DD (UTC, EXCLUDED): a one-day window is from=2026-11-01, to=2026-11-02. Default: today, so the window ends yesterday.',
  ),
  scope: scopeArg,
  limit: limitArg(100, 20).describe('Rows per list (1-100), after sorting by count or impressions.'),
  format: formatArg,
});

const toDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/** Milliseconds at 00:00 UTC of a `YYYY-MM-DD` date that really exists, else undefined. */
function parseDay(text: string): number | undefined {
  const ms = Date.parse(`${text}T00:00:00.000Z`);
  return Number.isNaN(ms) || toDay(ms) !== text ? undefined : ms;
}

const bad = (message: string, hint: string) => new LbError(ErrorCode.InputInvalid, message, { hint });

/** The window of a call: validated, with defaults from the clock (UTC). Exported for tests. */
export function resolveWindow(
  args: { from?: string | undefined; to?: string | undefined },
  nowMs: number,
): { from: string; to: string; days: number; notes: string[] } {
  const today = Math.floor(nowMs / DAY_MS) * DAY_MS;
  let fromMs = today - DEFAULT_WINDOW_DAYS * DAY_MS;
  let toMs = today;
  if (args.from !== undefined) {
    const v = parseDay(args.from);
    if (v === undefined) throw bad('from is not a real date.', 'Use YYYY-MM-DD, for example 2026-11-01.');
    fromMs = v;
  }
  if (args.to !== undefined) {
    const v = parseDay(args.to);
    if (v === undefined) throw bad('to is not a real date.', 'Use YYYY-MM-DD, for example 2026-12-01.');
    toMs = v;
  }
  if (args.from !== undefined && args.to === undefined && fromMs >= today) toMs = fromMs + DAY_MS;
  if (args.from === undefined && args.to !== undefined) fromMs = toMs - DEFAULT_WINDOW_DAYS * DAY_MS;
  if (fromMs >= toMs) {
    throw bad(
      'from must be before to; to is not part of the window.',
      'For one day pass from=D and to=D+1 (from=2026-11-01, to=2026-11-02).',
    );
  }
  if (fromMs > today) {
    throw bad(
      'The window starts in the future.',
      `Today is ${toDay(today)} (UTC). Pick a start on or before it.`,
    );
  }
  const days = Math.round((toMs - fromMs) / DAY_MS);
  if (days > MAX_WINDOW_DAYS) {
    throw bad(
      `The window is ${days} days; the longest is ${MAX_WINDOW_DAYS}.`,
      'Ask for a shorter window, or several windows one after another.',
    );
  }
  const notes: string[] = [];
  if (fromMs < today - RETENTION_DAYS * DAY_MS) {
    notes.push(
      'The window starts more than about 12 months ago: Live Search keeps search analytics for about a year, so the older days are probably empty.',
    );
  }
  if (toMs > today + DAY_MS) {
    notes.push(`to is after tomorrow (today is ${toDay(today)} UTC): days that have not happened are empty.`);
  } else if (toMs > today) {
    notes.push(`The window includes today (${toDay(today)} UTC), which is not finished yet.`);
  }
  return { from: toDay(fromMs), to: toDay(toMs), days, notes };
}

/** Descending by a numeric field; values that are not numbers go last. Stable. */
function byDesc<T>(rows: readonly T[], key: (r: T) => unknown): T[] {
  const n = (r: T) => {
    const v = Number(key(r));
    return Number.isFinite(v) ? v : Number.NEGATIVE_INFINITY;
  };
  return rows
    .map((r, i) => ({ r, i }))
    .sort((a, b) => n(b.r) - n(a.r) || a.i - b.i)
    .map((x) => x.r);
}

export const getSearchPerformance: ToolDefinition = defineTool({
  name: 'get_search_performance',
  title: 'Get search performance',
  description:
    'Report Live Search analytics for a date window: totals (searches, click-through, conversion, zero-result rate), most shown products with revenue, shopper terms that found no results in the window, and the most frequent terms. The window is the dates you give (default: the last 30 days). Use it to find what shoppers search for and where search fails; check_search_queries tests phrases you choose. Needs the admin group and an admin credential. `to` is exclusive. Not paged.',
  kind: 'read',
  group: 'admin',
  // One `analytics` request for every section.
  cost: 1,
  inputSchema: input,
  async handler(args, ctx) {
    const scope = resolveScope(ctx, args);
    requireAdminScope(scope, 'get_search_performance');
    const window = resolveWindow(args, ctx.clock.now());
    const sections: Section[] = SECTIONS.filter((s) => (args.sections ?? SECTIONS).includes(s));
    const { data } = await queryAdmin(
      ctx,
      scope,
      ANALYTICS_DOCUMENT,
      { types: sections.map((s) => ENUM[s]), start: window.from, end: window.to },
      { cache: false },
    );
    const a = data.analytics;
    const notes = [...window.notes];
    notes.push(
      `Window ${window.from} to ${window.to} (UTC, to excluded), ${window.days} day(s). Numbers and revenue are as the service gives them: no currency is assumed and rates are not converted.`,
    );
    const blocks: Array<
      { source: string; rows: object[]; columns: string[] } | { source: string; text: string }
    > = [];
    const structured: Record<string, unknown> = {
      scope: describeScope(scope),
      window: { from: window.from, to: window.to, days: window.days },
    };
    const lists: string[] = [];
    const cut = (name: string, total: number, shown: number) => {
      lists.push(`${name}: ${shown} of ${total}`);
      if (total > shown) {
        notes.push(`${name} has ${total} row(s); the ${shown} with the highest numbers are shown (limit).`);
      }
    };

    if (sections.includes('summary')) {
      if (a?.summary == null) {
        notes.push('The service returned no summary for this window.');
      } else {
        blocks.push({
          source: 'search summary',
          rows: [a.summary],
          columns: [
            'uniqueSearches',
            'clickThruRate',
            'conversionRate',
            'zeroResultsRate',
            'averageClickPos',
          ],
        });
        structured['summary'] = a.summary;
      }
    }
    if (sections.includes('popular_results')) {
      const all = a?.popularResults ?? [];
      const items = byDesc(all, (r) => r.impressions).slice(0, args.limit);
      cut('popular_results', all.length, items.length);
      if (items.length > 0) {
        blocks.push({
          source: 'popular results',
          rows: items,
          columns: ['topSku', 'productName', 'impressions', 'revenue', 'imageUrl'],
        });
      }
      structured['popularResults'] = items;
      structured['popularResultsTotal'] = all.length;
    }
    if (sections.includes('zero_results')) {
      const all = a?.zeroResults ?? [];
      const items = byDesc(all, (r) => r.count).slice(0, args.limit);
      cut('zero_results', all.length, items.length);
      if (items.length > 0) {
        blocks.push({ source: 'zero-result searches', rows: items, columns: ['searchQuery', 'count'] });
      }
      structured['zeroResults'] = items;
      structured['zeroResultsTotal'] = all.length;
    }
    if (sections.includes('unique_searches')) {
      const all = a?.uniqueSearchResults ?? [];
      const items = byDesc(all, (r) => r.count).slice(0, args.limit);
      cut('unique_searches', all.length, items.length);
      if (items.length > 0) {
        blocks.push({
          source: 'unique searches',
          rows: items,
          columns: ['searchQuery', 'count', 'refinements'],
        });
      }
      structured['uniqueSearches'] = items;
      structured['uniqueSearchesTotal'] = all.length;
    }
    return shapeResult(ctx, {
      summary: `Search performance for scope "${scope.name}", ${window.from} to ${window.to} (to excluded, ${window.days} day(s)): ${sections.join(', ')}${lists.length > 0 ? `; ${lists.join('; ')}` : ''}.`,
      notes,
      format: args.format,
      blocks,
      structured,
    });
  },
});
