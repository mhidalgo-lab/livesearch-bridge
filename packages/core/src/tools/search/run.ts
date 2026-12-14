// SPDX-License-Identifier: Apache-2.0
import type { ToolContext } from '../../context.ts';
import { type QueryResult, queryLiveSearch } from '../../graphql/client.ts';
import {
  LISTING_SCAN_CATALOG,
  LISTING_SCAN_STOREFRONT,
  PRODUCT_SEARCH_CATALOG,
  PRODUCT_SEARCH_OPTIMIZER,
  PRODUCT_SEARCH_STOREFRONT,
  type ProductSearchArgs,
  type ProductSearchData,
} from '../../livesearch/documents.ts';
import { type CommerceScope, customerGroupHash, type StoreScope } from '../../livesearch/scope.ts';

/** `productSearch` with the document that fits the scope's API, and the customer group in `context` as well. */
export async function runProductSearch(
  ctx: ToolContext,
  scope: StoreScope,
  variables: ProductSearchArgs,
): Promise<QueryResult<ProductSearchData>> {
  // A catalog view has no customer group: the Optimizer document takes no `context` (ADR-0013).
  if (scope.api === 'optimizer')
    return queryLiveSearch(ctx, scope, PRODUCT_SEARCH_OPTIMIZER, { ...variables });
  const doc = scope.api === 'catalog-service' ? PRODUCT_SEARCH_CATALOG : PRODUCT_SEARCH_STOREFRONT;
  return queryLiveSearch(ctx, scope, doc, {
    ...variables,
    context: { customerGroup: await customerGroupHash(scope.customerGroup) },
  });
}

/** The listing-scan document for the scope's API, with the customer group in `context` as well. */
export async function runListingScan(
  ctx: ToolContext,
  scope: CommerceScope,
  variables: ProductSearchArgs,
): Promise<QueryResult<ProductSearchData>> {
  const doc = scope.api === 'catalog-service' ? LISTING_SCAN_CATALOG : LISTING_SCAN_STOREFRONT;
  return queryLiveSearch(ctx, scope, doc, {
    ...variables,
    context: { customerGroup: await customerGroupHash(scope.customerGroup) },
  });
}
