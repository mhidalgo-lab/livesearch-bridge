// SPDX-License-Identifier: Apache-2.0
import { z } from 'zod';
import { checkAttributes, toClauses, toSort } from '../../livesearch/filters.ts';
import { facetColumns, facetRows, productRow, sharedPathNotes } from '../../livesearch/normalize.ts';
import { describeScope, scopeFingerprint } from '../../livesearch/scope.ts';
import { itemLink } from '../../livesearch/storefront.ts';
import { shapeResult } from '../../output/result.ts';
import { bindingHash, decodeCursor, encodeCursor } from '../../paging.ts';
import { defineTool, type ToolDefinition } from '../../tool.ts';
import {
  categoryPathArg,
  cursorArg,
  customerGroupArg,
  filtersArg,
  formatArg,
  limitArg,
  pageLinks,
  phraseArg,
  resolveScope,
  scopeArg,
  sortArg,
  withCategoryFilter,
} from '../common.ts';
import { runProductSearch } from './run.ts';

export const PRODUCT_COLUMNS: readonly string[] = [
  'position',
  'sku',
  'name',
  'type',
  'price',
  'regularPrice',
  'matched',
  'url',
];

const input = z.object({
  phrase: phraseArg,
  category_path: categoryPathArg,
  filters: filtersArg,
  sort: sortArg,
  include_facets: z.boolean().default(false).describe('Also return facets and bucket counts.'),
  scope: scopeArg,
  customer_group: customerGroupArg,
  limit: limitArg(),
  cursor: cursorArg,
  format: formatArg,
});

export const searchProducts: ToolDefinition = defineTool({
  name: 'search_products',
  title: 'Search products',
  description:
    'Run a Live Search product search exactly as a shopper in a given store view and customer group would see it: phrase, category path, attribute filters and sort, returning the top results in ranked order (products, prices, stock) as a search or category page lists them, sorted by relevance, price or name. Use get_facets for facet counts only and diagnose_product_visibility to explain why a SKU is missing. Paged: pass nextCursor back as cursor.',
  kind: 'read',
  group: 'search',
  // One search, plus attribute metadata when cold and a custom filter or sort is used, plus the category tree when
  // cold and category_path is given.
  cost: 3,
  inputSchema: input,
  async handler(args, ctx) {
    const scope = resolveScope(ctx, args);
    const category = await withCategoryFilter(ctx, scope, args.category_path, args.filters);
    const { filters } = category;
    const binding = bindingHash({
      tool: 'search_products',
      scope: scopeFingerprint(scope),
      phrase: args.phrase,
      filters,
      sort: args.sort,
      facets: args.include_facets,
    });
    const paging =
      args.cursor === undefined ? { page: 1, size: args.limit } : decodeCursor(args.cursor, binding);
    const page = typeof paging.page === 'number' ? paging.page : 1;
    const size = Math.min(paging.size, ctx.limits.maxRows);
    const { notes } = await checkAttributes(ctx, scope, filters, args.sort);
    notes.unshift(...category.notes);

    const { data, warnings } = await runProductSearch(ctx, scope, {
      phrase: args.phrase,
      filter: toClauses(filters),
      sort: toSort(args.sort),
      current_page: page,
      page_size: size,
    });
    const result = data.productSearch;
    const withView = scope.api !== 'search';
    const items = (result?.items ?? []).map((item, i) =>
      productRow(item, (page - 1) * size + i + 1, withView),
    );
    const rowLinks = (result?.items ?? []).map((item) => itemLink(scope.storefront, item));
    const links = pageLinks(scope, args.phrase, args.category_path, category.path);
    notes.push(...links.notes);
    const total = typeof result?.total_count === 'number' ? result.total_count : undefined;
    const totalPages = result?.page_info?.total_pages ?? undefined;
    const more =
      typeof totalPages === 'number' ? page < totalPages : total !== undefined && page * size < total;
    const nextCursor = more && items.length > 0 ? encodeCursor(page + 1, size, binding) : undefined;
    const facets = args.include_facets ? facetRows(result?.facets) : undefined;

    const missingViews = items.filter((r) => r.viewMissing).length;
    if (missingViews > 0) {
      notes.push(
        `${missingViews} item(s) came back without productView: the catalog view data for this scope is not indexed, or the scope (website, store, store view, customer group) does not match what was exported. Prices fall back to product.price_range.`,
      );
    }
    if (facets) notes.push(...sharedPathNotes(facets.rows));
    if (facets && facets.bucketsCut > 0)
      notes.push(`${facets.bucketsCut} facet bucket(s) beyond 50 per facet were left out.`);
    if (warnings.length > 0)
      notes.push(`Live Search reported ${warnings.length} warning(s); see the warnings block.`);
    if (total === 0) {
      notes.push('No results. diagnose_product_visibility explains why a specific SKU does not appear.');
    }

    const summary =
      total === undefined
        ? `${items.length} product(s) on page ${page} for scope "${scope.name}" (total not reported).`
        : `${total} product(s) match in scope "${scope.name}"; showing ${items.length} from position ${(page - 1) * size + 1}.`;
    return shapeResult(ctx, {
      summary,
      notes,
      format: args.format,
      blocks: [
        ...category.blocks,
        { source: 'products', rows: items, columns: PRODUCT_COLUMNS },
        ...(facets
          ? [
              {
                source: 'facets',
                rows: facets.rows,
                columns: facetColumns(facets.rows),
                format: 'auto' as const,
              },
            ]
          : []),
        ...(warnings.length > 0
          ? [{ source: 'upstream warnings', text: JSON.stringify(warnings, null, 1) }]
          : []),
      ],
      structured: {
        scope: describeScope(scope),
        ...(total === undefined ? {} : { totalCount: total }),
        ...category.structured,
        page,
        items: scope.storefront === undefined ? items : items.map((r, i) => withLink(r, rowLinks[i])),
        ...(Object.keys(links.structured).length === 0 ? {} : { links: links.structured }),
        ...(facets ? { facets: facets.rows } : {}),
        ...(nextCursor === undefined ? {} : { nextCursor }),
        ...(warnings.length > 0 ? { warnings } : {}),
      },
    });
  },
});

/** A row with its storefront link (structured content only: the link may carry upstream text). */
const withLink = <T extends object>(row: T, link: string | undefined): T & { storefrontUrl?: string } =>
  link === undefined ? row : { ...row, storefrontUrl: link };
