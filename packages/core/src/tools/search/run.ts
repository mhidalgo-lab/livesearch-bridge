// SPDX-License-Identifier: Apache-2.0
import type { ToolContext } from '../../context.ts';
import { type QueryResult, queryLiveSearch } from '../../graphql/client.ts';
import {
  PRODUCT_SEARCH_CATALOG,
  PRODUCT_SEARCH_STOREFRONT,
  type ProductSearchArgs,
  type ProductSearchData,
} from '../../livesearch/documents.ts';
import { customerGroupHash, type StoreScope } from '../../livesearch/scope.ts';

/** `productSearch` with the document that fits the scope's API, and the customer group in `context` as well. */
export async function runProductSearch(
  ctx: ToolContext,
  scope: StoreScope,
  variables: ProductSearchArgs,
): Promise<QueryResult<ProductSearchData>> {
  const doc = scope.api === 'catalog-service' ? PRODUCT_SEARCH_CATALOG : PRODUCT_SEARCH_STOREFRONT;
  return queryLiveSearch(ctx, scope, doc, {
    ...variables,
    context: { customerGroup: await customerGroupHash(scope.customerGroup) },
  });
}
