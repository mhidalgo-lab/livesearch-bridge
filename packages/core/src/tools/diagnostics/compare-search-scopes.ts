// SPDX-License-Identifier: Apache-2.0
import { z } from 'zod';
import { ErrorCode, LbError } from '../../errors.ts';
import { queryLiveSearch } from '../../graphql/client.ts';
import { PRODUCT_PROBE } from '../../livesearch/documents.ts';
import { toClauses, toSort } from '../../livesearch/filters.ts';
import { customerGroupHash, isCustomerGroup, scopeFingerprint } from '../../livesearch/scope.ts';
import { shapeResult } from '../../output/result.ts';
import { defineTool, type ToolDefinition } from '../../tool.ts';
import {
  categoryPathArg,
  filtersArg,
  formatArg,
  limitArg,
  phraseArg,
  resolveScope,
  sortArg,
  withCategoryFilter,
} from '../common.ts';

const target = z.object({
  scope: z
    .string()
    .regex(/^[a-z][a-z0-9_-]{0,31}$/)
    .optional()
    .describe('Scope name; default scope when left out.'),
  customer_group: z
    .string()
    .refine(isCustomerGroup, 'a numeric customer group id or its sha1 hex hash')
    .optional(),
});

const input = z.object({
  phrase: phraseArg,
  category_path: categoryPathArg,
  filters: filtersArg,
  sort: sortArg,
  compare: z
    .array(target)
    .min(2)
    .max(3)
    .describe('Two or three scope / customer group combinations to compare.'),
  limit: limitArg(50, 20),
  format: formatArg,
});

export const compareSearchScopes: ToolDefinition = defineTool({
  name: 'compare_search_scopes',
  title: 'Compare search across scopes',
  description:
    'Run the same search in two or three scopes or customer groups and compare them side by side: which SKUs appear where, and at which position. Use it for "why does a B2B buyer see different results than a guest" or store view differences. Use search_products for one scope with full product details. Not paged.',
  kind: 'read',
  group: 'diagnostics',
  // One search per target (at most 3) and the category tree when cold.
  cost: 4,
  inputSchema: input,
  async handler(args, ctx) {
    const scopes = args.compare.map((t) => resolveScope(ctx, t));
    if (new Set(scopes.map(scopeFingerprint)).size !== scopes.length) {
      throw new LbError(
        ErrorCode.InputInvalid,
        'Two of the compared targets are the same scope and customer group.',
        {
          hint: 'Compare different scopes or customer groups.',
        },
      );
    }
    // The category is resolved in the first target's tree: category paths are per store view, not per group.
    const category = await withCategoryFilter(
      ctx,
      scopes[0] as (typeof scopes)[number],
      args.category_path,
      args.filters,
    );
    const { filters } = category;
    const labels = scopes.map(
      (s) =>
        `${s.name}/g${s.customerGroup.length > 10 ? `${s.customerGroup.slice(0, 7)}…` : s.customerGroup}`,
    );
    const results = await Promise.all(
      scopes.map(async (scope) => {
        const { data } = await queryLiveSearch(ctx, scope, PRODUCT_PROBE, {
          phrase: args.phrase,
          filter: toClauses(filters),
          sort: toSort(args.sort),
          page_size: args.limit,
          context: { customerGroup: await customerGroupHash(scope.customerGroup) },
        });
        const items = data.productSearch?.items ?? [];
        return {
          total: data.productSearch?.total_count ?? undefined,
          skus: items.map((i) => i?.product?.sku).filter((s): s is string => typeof s === 'string'),
        };
      }),
    );
    const all = [...new Set(results.flatMap((r) => r.skus))];
    const rows = all.map((sku) => {
      const row: Record<string, unknown> = { sku };
      results.forEach((r, i) => {
        const at = r.skus.indexOf(sku);
        row[labels[i] as string] = at >= 0 ? at + 1 : '-';
      });
      return row;
    });
    const onlyIn = results.map((r, i) => ({
      target: labels[i],
      total: r.total,
      onlyHere: r.skus.filter((s) => results.every((o, j) => j === i || !o.skus.includes(s))).length,
    }));
    return shapeResult(ctx, {
      summary: `Compared ${scopes.length} targets over the first ${args.limit} results: ${onlyIn
        .map((o) => `${o.target} has ${o.total ?? '?'} total, ${o.onlyHere} only there`)
        .join('; ')}.`,
      notes: [
        ...category.notes,
        'Cells show the position of each SKU in each target; "-" means not in its first results.',
      ],
      format: args.format,
      blocks: [...category.blocks, { source: 'comparison', rows, columns: ['sku', ...labels] }],
      structured: { targets: labels, totals: onlyIn, items: rows },
    });
  },
});
