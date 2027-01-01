// SPDX-License-Identifier: Apache-2.0
import { z } from 'zod';
import type { ToolContext } from '../../context.ts';
import { ErrorCode, isLbError, LbError } from '../../errors.ts';
import { queryLiveSearch } from '../../graphql/client.ts';
import {
  CATEGORY_PATH_RE,
  type CategoryTree,
  loadCategoryTree,
  resolveInTree,
} from '../../livesearch/categories.ts';
import { CHECK_SEARCH_QUERY } from '../../livesearch/documents.ts';
import {
  type CommerceScope,
  customerGroupHash,
  describeScope,
  type StoreScope,
} from '../../livesearch/scope.ts';
import { matched, rankIn, readSearch } from '../../livesearch/search-read.ts';
import { shapeResult } from '../../output/result.ts';
import { defineTool, type ToolDefinition } from '../../tool.ts';
import {
  categoryPathArg,
  customerGroupArg,
  formatArg,
  phraseArg,
  resolveCommerceScope,
  scopeArg,
} from '../common.ts';

/** The most upstream requests one call makes: one per query, the category tree included. */
const MAX_REQUESTS = 20;
const MAX_QUERIES = 20;
const TOP_N = 5;
const DEFAULT_WINDOW = 20;
const HARD_WINDOW = 500;
const CONCURRENCY = 4;
const MAX_SUGGESTIONS = 5;

const queryItem = z.object({
  phrase: phraseArg,
  category_path: categoryPathArg,
  expect_skus: z
    .array(z.string().min(1).max(128))
    .max(10)
    .default([])
    .describe('SKUs that must rank for this phrase, e.g. ["TENT-2P"].'),
  max_rank: z
    .number()
    .int()
    .min(1)
    .max(HARD_WINDOW)
    .optional()
    .describe(
      `Every expected SKU must rank at this position or better (1-${HARD_WINDOW}). Default ${DEFAULT_WINDOW}.`,
    ),
  min_results: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe('Fewest results the query must return, e.g. 1. Default 1; 0 accepts an empty result.'),
});

const input = z.object({
  queries: z
    .array(queryItem)
    .min(1)
    .max(MAX_QUERIES)
    .describe('Queries to check, 1-20, each with a phrase and optional expectations.'),
  scope: scopeArg,
  customer_group: customerGroupArg,
  format: formatArg,
});

/** What one query of a check came to. Holds catalog text (`topSkus`, `suggestions`, `categoryPath`). */
export interface QueryOutcome {
  index: number;
  /** `unknown`: an answer came back, but with gaps that leave an expectation open. */
  status: 'pass' | 'fail' | 'unknown' | 'error' | 'not_run';
  total?: number;
  window?: number;
  topSkus: string[];
  /** `unknown`: the SKU was not read and the answer has gaps, so a null `rank` does not mean absent. */
  expected: Array<{ sku: string; rank: number | null; ok: boolean; unknown?: true }>;
  suggestions: string[];
  failed: string[];
  error?: string;
  upstream?: boolean;
  categoryPath?: string;
  /** The code that stopped a query before it ran: the call budget, or the workspace's daily quota. */
  refused?: string;
}

/** One query of a check, as the input schema accepts it (defaults filled in). */
export interface CheckQuery {
  readonly phrase: string;
  readonly category_path?: string | undefined;
  readonly expect_skus: readonly string[];
  readonly max_rank?: number | undefined;
  readonly min_results?: number | undefined;
}

/** What a saved check holds (a search quality monitor, ADR-0022): the tool's queries and customer group. */
export const savedCheckSchema: z.ZodType<{ queries: CheckQuery[]; customer_group?: string | undefined }> = z
  .object({ queries: input.shape.queries, customer_group: customerGroupArg })
  .strict();

export interface CheckRun {
  readonly outcomes: readonly QueryOutcome[];
  readonly categoryRows: Array<Record<string, unknown>>;
  /** Upstream requests this check was limited to. */
  readonly cap: number;
  /** The largest window read. */
  readonly maxWindow: number;
  readonly windowCut: boolean;
  /** Upstream requests the check spent. */
  readonly requests: number;
}

/** Reads the category tree once for the whole call (it counts against the ceiling), and resolves names with it. */
function categoryResolver(ctx: ToolContext, scope: StoreScope) {
  let tree: Promise<CategoryTree | undefined> | undefined;
  const load = (): Promise<CategoryTree | undefined> => {
    tree ??= loadCategoryTree(ctx, scope).catch((e: unknown) => {
      if (isLbError(e) && e.code === ErrorCode.LimitResponseTooLarge) return undefined;
      throw e;
    });
    return tree;
  };
  // A failed read is not fatal here: queries without a category still run, and each query that needs the tree
  // reports the error itself.
  const preload = async (): Promise<void> => {
    if (scope.api === 'catalog-service') await load().catch(() => undefined);
  };
  const resolved = new Map<string, Promise<{ path: string; name: string | undefined }>>();
  const resolve = async (value: string): Promise<{ path: string; name: string | undefined }> => {
    if (scope.api !== 'catalog-service') {
      if (CATEGORY_PATH_RE.test(value)) return { path: value, name: undefined };
      throw new LbError(
        ErrorCode.InputInvalid,
        'Category names can only be resolved on a catalog-service scope.',
      );
    }
    const loaded = await load();
    if (loaded === undefined) {
      if (CATEGORY_PATH_RE.test(value)) return { path: value, name: undefined };
      throw new LbError(ErrorCode.InputInvalid, 'The category tree is too large to read.');
    }
    const r = resolveInTree(loaded.nodes, value);
    return { path: r.path, name: r.match?.name };
  };
  const resolveOnce = (value: string) => {
    let r = resolved.get(value);
    if (r === undefined) {
      r = resolve(value);
      resolved.set(value, r);
    }
    return r;
  };
  return { resolve: resolveOnce, preload };
}

/** Runs the queries of a check in one scope, inside the call budget. The tool and the monitors share it. */
export async function runQueryChecks(
  ctx: ToolContext,
  scope: CommerceScope,
  queries: readonly CheckQuery[],
): Promise<CheckRun> {
  const startUsed = ctx.budget.used;
  const cap = Math.min(MAX_REQUESTS, ctx.budget.remaining);
  const customerGroup = await customerGroupHash(scope.customerGroup);
  const categories = categoryResolver(ctx, scope);
  const maxWindow = Math.min(HARD_WINDOW, ctx.limits.maxRows);
  const outcomes: QueryOutcome[] = queries.map((_, index) => ({
    index,
    status: 'not_run',
    topSkus: [],
    expected: [],
    suggestions: [],
    failed: [],
  }));
  const categoryRows: Array<Record<string, unknown>> = [];
  let inflight = 0;
  let next = 0;
  let windowCut = false;

  const runOne = async (index: number): Promise<void> => {
    const q = queries[index] as CheckQuery;
    const out = outcomes[index] as QueryOutcome;
    const wanted = Math.max(q.max_rank ?? DEFAULT_WINDOW, TOP_N);
    const window = Math.min(wanted, maxWindow);
    if (window < (q.max_rank ?? 0)) windowCut = true;
    let upstreamStep = false;
    try {
      const filter: Array<{ attribute: string; eq: string }> = [];
      if (q.category_path !== undefined) {
        const c = await categories.resolve(q.category_path);
        out.categoryPath = c.path;
        filter.push({ attribute: 'categoryPath', eq: c.path });
        if (c.path !== q.category_path)
          categoryRows.push({ query: index, input: q.category_path, path: c.path, name: c.name ?? '' });
      }
      if (!ctx.budget.canSpend()) {
        out.status = 'not_run';
        out.refused = ErrorCode.BudgetExhausted;
        return;
      }
      upstreamStep = true;
      const { data, warnings } = await queryLiveSearch(ctx, scope, CHECK_SEARCH_QUERY, {
        phrase: q.phrase,
        filter,
        current_page: 1,
        page_size: window,
        context: { customerGroup },
      });
      const result = data.productSearch;
      const read = readSearch(result, warnings, window, (i) => i.product?.sku);
      const { total } = read;
      if (total !== undefined) out.total = total;
      out.window = window;
      out.topSkus = read.skus.slice(0, TOP_N).filter((s) => s !== undefined);
      const limit = Math.min(q.max_rank ?? DEFAULT_WINDOW, window);
      out.expected = q.expect_skus.map((sku) => {
        const rank = rankIn(read, sku);
        // Not read, in an answer with gaps: neither there nor missing.
        if (rank === undefined) return { sku, rank: null, ok: false, unknown: true };
        return { sku, rank, ok: rank !== null && rank <= limit };
      });
      if (out.expected.some((e) => !e.ok && e.unknown !== true)) out.failed.push('expect_skus');
      if (total !== undefined && total < (q.min_results ?? 1)) out.failed.push('min_results');
      const unproven =
        out.expected.some((e) => e.unknown) ||
        (total === undefined &&
          (matched(read) === undefined || read.skus.filter(Boolean).length < (q.min_results ?? 1)));
      if (total === 0) {
        out.suggestions = (result?.suggestions ?? [])
          .filter((s): s is string => typeof s === 'string' && s !== '')
          .slice(0, MAX_SUGGESTIONS);
      }
      // One proven failure is a failure; a pass needs everything that was asked to be proven.
      out.status = out.failed.length > 0 ? 'fail' : unproven ? 'unknown' : 'pass';
    } catch (e) {
      if (isLbError(e) && e.code === ErrorCode.BudgetExhausted) {
        out.status = 'not_run';
        out.refused = e.code;
        return;
      }
      out.status = 'error';
      // Never rethrow: the other workers would keep spending requests after the call failed.
      out.error = isLbError(e) ? e.code : ErrorCode.Internal;
      out.upstream = upstreamStep;
    }
  };

  // The tree is read once, before any search, so its request is counted against the ceiling up front.
  if (queries.some((q) => q.category_path !== undefined) && ctx.budget.canSpend()) await categories.preload();

  // Bounded concurrency; a worker starts a query only while the call is inside min(20, budget) requests.
  const worker = async (): Promise<void> => {
    for (;;) {
      const spent = ctx.budget.used - startUsed;
      if (next >= queries.length || spent + inflight >= cap || inflight + 1 > ctx.budget.remaining) return;
      const index = next++;
      inflight++;
      try {
        await runOne(index);
      } finally {
        inflight--;
      }
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  // Workers stop early when in-flight queries might use the last requests; those may have been cache hits or
  // failed before a request. Run what still fits, one at a time, so no query is reported as not run needlessly.
  while (next < queries.length && ctx.budget.used - startUsed < cap && ctx.budget.canSpend()) {
    await runOne(next++);
  }
  return { outcomes, categoryRows, cap, maxWindow, windowCut, requests: ctx.budget.used - startUsed };
}

export const checkSearchQueries: ToolDefinition = defineTool({
  name: 'check_search_queries',
  title: 'Check search queries',
  description:
    'Audit up to 20 phrases against expectations: hit count, zero-hit phrases, rank of expected products (max_rank), min_results, suggestions for empty phrases; pass, fail or unknown per phrase, for one store view and customer group. Use search_products to browse one list and diagnose_product_visibility to explain a missing SKU. Not paged. Cold call: up to 20 Live Search requests; phrases beyond the budget are reported as not run.',
  kind: 'read',
  group: 'search',
  // One request per query; a category name read from the tree (once for the whole call) takes one of the same 20.
  cost: MAX_REQUESTS,
  task: true,
  view: true,
  inputSchema: input,
  async handler(args, ctx) {
    const scope = resolveCommerceScope(ctx, args, 'check_search_queries');
    const queries = args.queries as CheckQuery[];
    const { outcomes, categoryRows, cap, maxWindow, windowCut, requests } = await runQueryChecks(
      ctx,
      scope,
      queries,
    );

    const ran = outcomes.filter((o) => o.status !== 'not_run');
    const notRun = outcomes.filter((o) => o.status === 'not_run');
    const failedOutcomes = outcomes.filter((o) => o.status === 'error');
    const first = failedOutcomes[0];
    if (
      first !== undefined &&
      ran.length === failedOutcomes.length &&
      failedOutcomes.every((o) => o.upstream === true && o.error === first.error)
    ) {
      throw new LbError(first.error as ErrorCode, 'Every query failed before a result came back.', {
        hint: 'whoami checks the connection and the scope; fix that and run the check again.',
      });
    }
    const pass = outcomes.filter((o) => o.status === 'pass').length;
    const fail = outcomes.filter((o) => o.status === 'fail').length;
    const unknown = outcomes.filter((o) => o.status === 'unknown').length;
    const errored = failedOutcomes.length;

    const notes: string[] = [];
    if (notRun.length > 0)
      notes.push(
        `Partial: ${notRun.length} of ${queries.length} queries were not run because the call is limited to ${cap} upstream requests; the not run block names them by index. Run them in another call.`,
      );
    if (errored > 0)
      notes.push(
        `${errored} query(ies) failed with an error code (see the queries block); they count as neither pass nor fail.`,
      );
    if (outcomes.some((o) => o.status === 'unknown' || o.expected.some((e) => e.unknown)))
      notes.push(
        'Live Search sent an incomplete answer for some queries: what it leaves open is reported as unknown, neither pass nor fail. Run them again.',
      );
    if (windowCut)
      notes.push(
        `max_rank was cut to ${maxWindow}, the largest window this server reads; ranks beyond it show as absent.`,
      );
    if (outcomes.some((o) => o.total === 0))
      notes.push(
        'Queries with zero results list suggestions when Live Search returns any. diagnose_product_visibility explains a missing SKU.',
      );
    if (outcomes.some((o) => o.expected.some((e) => e.rank === null && e.unknown !== true)))
      notes.push(
        'A SKU shown without a rank is absent from the window read (the first max_rank results, default 20).',
      );

    const rows = outcomes.map((o) => ({
      query: o.index,
      phrase: (queries[o.index] as CheckQuery).phrase,
      status: o.status,
      total: o.total ?? '',
      zeroResults: o.total === undefined ? '' : o.total === 0,
      failed: o.failed.join(', '),
      topSkus: o.topSkus.join(', '),
      ...(o.error === undefined ? {} : { error: o.error }),
    }));
    const expectedRows = outcomes.flatMap((o) =>
      o.expected.map((e) => ({
        query: o.index,
        sku: e.sku,
        rank: e.rank ?? (e.unknown ? 'unknown' : 'absent'),
        ok: e.unknown ? '' : e.ok,
      })),
    );
    const suggestionRows = outcomes.flatMap((o) =>
      o.suggestions.map((suggestion) => ({ query: o.index, suggestion })),
    );

    return shapeResult(ctx, {
      summary: `${pass} of ${queries.length} queries pass, ${fail} fail${unknown ? `, ${unknown} unknown` : ''}${errored ? `, ${errored} errored` : ''}${notRun.length ? `, ${notRun.length} not run` : ''} in scope "${scope.name}" (${requests} upstream request(s)).`,
      notes,
      format: args.format,
      blocks: [
        {
          source: 'queries',
          rows,
          columns: ['query', 'phrase', 'status', 'total', 'zeroResults', 'failed', 'topSkus', 'error'],
        },
        ...(expectedRows.length > 0
          ? [{ source: 'expected skus', rows: expectedRows, columns: ['query', 'sku', 'rank', 'ok'] }]
          : []),
        ...(suggestionRows.length > 0
          ? [{ source: 'suggestions', rows: suggestionRows, columns: ['query', 'suggestion'] }]
          : []),
        ...(categoryRows.length > 0
          ? [{ source: 'category', rows: categoryRows, columns: ['query', 'input', 'path', 'name'] }]
          : []),
        ...(notRun.length > 0
          ? [
              {
                source: 'not run',
                rows: notRun.map((o) => ({
                  query: o.index,
                  phrase: (queries[o.index] as CheckQuery).phrase,
                })),
                columns: ['query', 'phrase'],
              },
            ]
          : []),
      ],
      structured: {
        scope: describeScope(scope),
        passed: pass,
        failed: fail,
        unknown,
        errored,
        notRun: notRun.map((o) => o.index),
        items: outcomes.map((o) => ({
          query: o.index,
          phrase: (queries[o.index] as CheckQuery).phrase,
          status: o.status,
          ...(o.total === undefined ? {} : { totalCount: o.total, zeroResults: o.total === 0 }),
          ...(o.window === undefined ? {} : { window: o.window }),
          ...(o.categoryPath === undefined ? {} : { categoryPath: o.categoryPath }),
          topSkus: o.topSkus,
          expected: o.expected,
          ...(o.suggestions.length > 0 ? { suggestions: o.suggestions } : {}),
          failed: o.failed,
          ...(o.error === undefined ? {} : { error: o.error }),
        })),
      },
    });
  },
});
