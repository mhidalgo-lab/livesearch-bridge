// SPDX-License-Identifier: Apache-2.0
import { z } from 'zod';
import { ErrorCode, LbError } from '../../errors.ts';
import { queryLiveSearch } from '../../graphql/client.ts';
import { PRODUCT_PROBE } from '../../livesearch/documents.ts';
import { toClauses, toSort } from '../../livesearch/filters.ts';
import {
  customerGroupHash,
  groupLabel,
  groupName,
  isCustomerGroup,
  scopeFingerprint,
} from '../../livesearch/scope.ts';
import { shapeResult } from '../../output/result.ts';
import { defineTool, type ToolDefinition } from '../../tool.ts';
import {
  categoryPathArg,
  customerGroupsArg,
  filtersArg,
  formatArg,
  limitArg,
  phraseArg,
  resolveCommerceScope,
  resolveGroupScopes,
  scopeArg,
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
    .optional()
    .describe(
      'Two or three scope / customer group combinations to compare. Give exactly one of compare or customer_groups.',
    ),
  customer_groups: customerGroupsArg,
  scope: scopeArg,
  limit: limitArg(50, 20),
  format: formatArg,
});

const shortGroup = (g: string): string => (g.length > 10 ? `${g.slice(0, 7)}…` : g);

export const compareSearchScopes: ToolDefinition = defineTool({
  name: 'compare_search_scopes',
  title: 'Compare search across scopes',
  description:
    'Run the same search in two or three scopes (compare) or customer groups of one scope (customer_groups) and compare them side by side: which SKUs appear where, and at which position. Use it for "why does a B2B buyer see different results than a guest" or store view differences. Use search_products for one scope with full product details. Not paged.',
  kind: 'read',
  group: 'diagnostics',
  // One search per target (at most 3) and the category tree when cold.
  cost: 4,
  task: true,
  view: true,
  inputSchema: input,
  async handler(args, ctx) {
    if ((args.compare === undefined) === (args.customer_groups === undefined)) {
      throw new LbError(ErrorCode.InputInvalid, 'Give exactly one of compare or customer_groups.', {
        hint: 'compare takes two or three scope / customer group targets; customer_groups takes two or three group ids for one scope.',
      });
    }
    if (args.compare !== undefined && args.scope !== undefined) {
      throw new LbError(
        ErrorCode.InputInvalid,
        'scope goes with customer_groups; compare targets name their own.',
        {
          hint: 'Put scope inside each compare target, or use customer_groups with scope.',
        },
      );
    }
    const byGroup = args.customer_groups !== undefined;
    const scopes = args.customer_groups
      ? await resolveGroupScopes(ctx, args, args.customer_groups)
      : (args.compare ?? []).map((t) => resolveCommerceScope(ctx, t, 'compare_search_scopes'));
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
    const named = await Promise.all(
      scopes.map(async (s) => {
        if (byGroup) return groupLabel(s, s.customerGroup);
        const name = await groupName(s, s.customerGroup);
        return name === undefined ? `${s.name}/g${shortGroup(s.customerGroup)}` : `${s.name}/${name}`;
      }),
    );
    // Two groups may share a configured name: the label is a column key, so make it unique with the group id.
    const labels = named.map((l, i) =>
      named.indexOf(l) === named.lastIndexOf(l)
        ? l
        : `${l} (g${shortGroup((scopes[i] as (typeof scopes)[number]).customerGroup)})`,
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
      summary: `Compared ${scopes.length} ${byGroup ? `customer groups in scope "${(scopes[0] as (typeof scopes)[number]).name}"` : 'targets'} over the first ${args.limit} results: ${onlyIn
        .map((o) => `${o.target} has ${o.total ?? '?'} total, ${o.onlyHere} only there`)
        .join('; ')}.`,
      notes: [
        ...category.notes,
        'Cells show the position of each SKU in each target; "-" means not in its first results.',
      ],
      format: args.format,
      blocks: [...category.blocks, { source: 'comparison', rows, columns: ['sku', ...labels] }],
      structured: {
        ...(byGroup ? { scope: (scopes[0] as (typeof scopes)[number]).name } : {}),
        ...category.structured,
        targets: labels,
        totals: onlyIn,
        items: rows,
      },
    });
  },
});
