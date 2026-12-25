// SPDX-License-Identifier: Apache-2.0
import { z } from 'zod';
import { checkAttributes, toClauses } from '../../livesearch/filters.ts';
import { facetColumns, facetRows, sharedPathNotes } from '../../livesearch/normalize.ts';
import { describeScope } from '../../livesearch/scope.ts';
import { ALL_ROWS_STRUCTURED, shapeResult } from '../../output/result.ts';
import { defineTool, type ToolDefinition } from '../../tool.ts';
import {
  categoryPathArg,
  customerGroupArg,
  filtersArg,
  formatArg,
  phraseArg,
  resolveScope,
  scopeArg,
  withCategoryFilter,
} from '../common.ts';
import { runProductSearch } from './run.ts';

const input = z.object({
  phrase: phraseArg,
  category_path: categoryPathArg,
  filters: filtersArg,
  scope: scopeArg,
  customer_group: customerGroupArg,
  format: formatArg,
});

export const getFacets: ToolDefinition = defineTool({
  name: 'get_facets',
  title: 'Get facets',
  description:
    'List the facets (filters) and bucket counts Live Search returns for a phrase or category in a scope, the way a storefront filter sidebar sees them: how many products per value (per size, per color) and price ranges to narrow by. Use search_products for the products themselves and list_search_attributes for every filterable attribute. Not paged.',
  kind: 'read',
  group: 'search',
  // One search, attribute metadata and the category tree when cold.
  cost: 3,
  view: true,
  inputSchema: input,
  async handler(args, ctx) {
    const scope = resolveScope(ctx, args);
    const category = await withCategoryFilter(ctx, scope, args.category_path, args.filters);
    const { filters } = category;
    const { notes } = await checkAttributes(ctx, scope, filters, []);
    notes.unshift(...category.notes);
    const { data, warnings } = await runProductSearch(ctx, scope, {
      phrase: args.phrase,
      filter: toClauses(filters),
      page_size: 1,
    });
    const total = data.productSearch?.total_count ?? undefined;
    const { rows, bucketsCut } = facetRows(data.productSearch?.facets);
    const facetCount = new Set(rows.map((r) => r.attribute)).size;
    if (bucketsCut > 0) notes.push(`${bucketsCut} bucket(s) beyond 50 per facet were left out.`);
    notes.push(...sharedPathNotes(rows));
    if (facetCount === 0) {
      notes.push(
        'No facets came back. Facets appear only for attributes configured as facets in the Live Search admin, and only when the matching products have values for them.',
      );
    }
    return shapeResult(ctx, {
      summary: `${facetCount} facet(s), ${rows.length} bucket(s) for ${typeof total === 'number' ? `${total} matching product(s)` : 'the matching products'} in scope "${scope.name}".`,
      notes,
      format: args.format,
      blocks: [
        ...category.blocks,
        { source: 'facets', rows, columns: facetColumns(rows), cutHint: ALL_ROWS_STRUCTURED },
        ...(warnings.length > 0
          ? [{ source: 'upstream warnings', text: JSON.stringify(warnings, null, 1) }]
          : []),
      ],
      structured: {
        scope: describeScope(scope),
        ...(typeof total === 'number' ? { totalCount: total } : {}),
        ...category.structured,
        items: rows,
        ...(warnings.length > 0 ? { warnings } : {}),
      },
    });
  },
});
