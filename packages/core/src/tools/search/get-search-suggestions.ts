// SPDX-License-Identifier: Apache-2.0
import { z } from 'zod';
import { type QueryResult, queryLiveSearch } from '../../graphql/client.ts';
import {
  type ProductSearchData,
  SEARCH_SUGGESTIONS_CATALOG,
  SEARCH_SUGGESTIONS_STOREFRONT,
} from '../../livesearch/documents.ts';
import { productRow } from '../../livesearch/normalize.ts';
import { customerGroupHash, describeScope } from '../../livesearch/scope.ts';
import { shapeResult } from '../../output/result.ts';
import { defineTool, type ToolDefinition } from '../../tool.ts';
import { customerGroupArg, formatArg, resolveCommerceScope, scopeArg } from '../common.ts';
import { PRODUCT_COLUMNS } from './search-products.ts';

const MAX_PRODUCTS = 8;
const MAX_TERMS = 20;

const input = z.object({
  phrase: z
    .string()
    .min(1)
    .max(256)
    .describe('Partial phrase as typed in the search box, e.g. "ten" or "rain ja".'),
  scope: scopeArg,
  customer_group: customerGroupArg,
  limit: z
    .number()
    .int()
    .min(1)
    .max(MAX_PRODUCTS)
    .default(MAX_PRODUCTS)
    .describe(`Products to show (1-${MAX_PRODUCTS}).`),
  format: formatArg,
});

const strings = (list: readonly (string | null)[] | null | undefined): string[] =>
  (list ?? []).filter((s): s is string => typeof s === 'string' && s !== '').slice(0, MAX_TERMS);

export const getSearchSuggestions: ToolDefinition = defineTool({
  name: 'get_search_suggestions',
  title: 'Get search suggestions',
  description:
    'Show the autocomplete a shopper sees while typing (popover, typeahead): query suggestions, related terms and the first few hits for a partial phrase, in a store view and customer group. Use search_products for the full ranked result list and get_facets for facet counts. Not paged.',
  kind: 'read',
  group: 'search',
  cost: 1,
  inputSchema: input,
  async handler(args, ctx) {
    const scope = resolveCommerceScope(ctx, args, 'get_search_suggestions');
    const doc = scope.api === 'catalog-service' ? SEARCH_SUGGESTIONS_CATALOG : SEARCH_SUGGESTIONS_STOREFRONT;
    const { data, warnings }: QueryResult<ProductSearchData> = await queryLiveSearch(ctx, scope, doc, {
      phrase: args.phrase,
      page_size: args.limit,
      context: { customerGroup: await customerGroupHash(scope.customerGroup) },
    });
    const result = data.productSearch;
    const suggestions = strings(result?.suggestions);
    const relatedTerms = strings(result?.related_terms);
    const withView = scope.api === 'catalog-service';
    const items = (result?.items ?? [])
      .slice(0, args.limit)
      .map((item, i) => productRow(item, i + 1, withView));
    const notes: string[] = [];
    if (suggestions.length === 0 && relatedTerms.length === 0)
      notes.push(
        'No suggestions or related terms came back: the service may not return them for this phrase, scope or API, or the store has none configured. search_products shows the ranked results.',
      );
    if (warnings.length > 0)
      notes.push(`Live Search reported ${warnings.length} warning(s); see the warnings block.`);
    return shapeResult(ctx, {
      summary: `${suggestions.length} suggestion(s), ${relatedTerms.length} related term(s) and ${items.length} product(s) for the phrase in scope "${scope.name}".`,
      notes,
      format: args.format,
      blocks: [
        {
          source: 'suggestions',
          rows: suggestions.map((suggestion) => ({ suggestion })),
          columns: ['suggestion'],
        },
        { source: 'related terms', rows: relatedTerms.map((term) => ({ term })), columns: ['term'] },
        { source: 'products', rows: items, columns: PRODUCT_COLUMNS },
        ...(warnings.length > 0
          ? [{ source: 'upstream warnings', text: JSON.stringify(warnings, null, 1) }]
          : []),
      ],
      structured: {
        scope: describeScope(scope),
        suggestions,
        relatedTerms,
        items,
        ...(warnings.length > 0 ? { warnings } : {}),
      },
    });
  },
});
