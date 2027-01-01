// SPDX-License-Identifier: Apache-2.0
import type { ToolContext } from '../context.ts';
import { queryLiveSearch } from '../graphql/client.ts';
import { PRODUCT_PROBE, PRODUCT_PROBE_OPTIMIZER, type SearchClauseInput } from '../livesearch/documents.ts';
import { productRow } from '../livesearch/normalize.ts';
import { customerGroupHash, type StoreScope } from '../livesearch/scope.ts';
import { readSearch, type SearchRead } from '../livesearch/search-read.ts';

export interface ProbeResult extends SearchRead {
  readonly firstPrice: string | undefined;
  /** The first item's `canonical_url`: upstream text, only ever used through `productLink`. */
  readonly firstUrl?: string;
}

/** The cheapest search: counts and SKUs only (one request). */
export async function probe(
  ctx: ToolContext,
  scope: StoreScope,
  phrase: string,
  filter: readonly SearchClauseInput[],
  pageSize = 1,
  options: { readonly cache?: boolean } = {},
): Promise<ProbeResult> {
  if (scope.api === 'optimizer') {
    const { data, warnings } = await queryLiveSearch(
      ctx,
      scope,
      PRODUCT_PROBE_OPTIMIZER,
      { phrase, filter, page_size: pageSize },
      options.cache === false ? { cache: false } : {},
    );
    const items = data.productSearch?.items ?? [];
    const row = productRow(items[0] ?? null, 1, true);
    return {
      ...readSearch(data.productSearch, warnings, pageSize, (i) => i.productView?.sku),
      firstPrice: row.price,
      ...(row.url === undefined ? {} : { firstUrl: row.url }),
    };
  }
  const { data, warnings } = await queryLiveSearch(
    ctx,
    scope,
    PRODUCT_PROBE,
    {
      phrase,
      filter,
      page_size: pageSize,
      context: { customerGroup: await customerGroupHash(scope.customerGroup) },
    },
    options.cache === false ? { cache: false } : {},
  );
  const items = data.productSearch?.items ?? [];
  const price = items[0]?.product?.price_range?.minimum_price?.final_price;
  return {
    ...readSearch(data.productSearch, warnings, pageSize, (i) => i.product?.sku),
    firstPrice:
      typeof price?.value === 'number'
        ? `${price.value}${price.currency ? ` ${price.currency}` : ''}`
        : undefined,
    ...(typeof items[0]?.product?.canonical_url === 'string'
      ? { firstUrl: items[0].product.canonical_url }
      : {}),
  };
}
