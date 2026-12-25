// SPDX-License-Identifier: Apache-2.0
// The typed GraphQL documents this server sends (ADR-0007). Each is a static constant; values are variables only.
// Field selections are limited to what the tools use. Fields marked "to verify" in docs/RESEARCH.md are checked by the
// schema contract test once a schema snapshot is available (scripts/livesearch-schema.ts).
import { defineDocument, type GraphQLDocument } from '../graphql/document.ts';

// ---- Shared input and output types -------------------------------------------------------------------------------

export interface SearchClauseInput {
  readonly attribute: string;
  readonly eq?: string;
  readonly in?: readonly string[];
  readonly range?: { readonly from?: number; readonly to?: number };
}

export interface ProductSearchSortInput {
  readonly attribute: string;
  readonly direction: 'ASC' | 'DESC';
}

export interface QueryContextInput {
  readonly customerGroup: string;
}

export interface Money {
  readonly value?: number | null;
  readonly currency?: string | null;
}

export interface ProductPrice {
  readonly regular_price?: Money | null;
  readonly final_price?: Money | null;
}

export interface ProductInterfaceData {
  readonly __typename?: string;
  readonly sku?: string | null;
  readonly name?: string | null;
  readonly canonical_url?: string | null;
  readonly image?: { readonly url?: string | null } | null;
  readonly price_range?: {
    readonly minimum_price?: ProductPrice | null;
    readonly maximum_price?: ProductPrice | null;
  } | null;
}

export interface ViewAmount {
  readonly amount?: Money | null;
}

export interface ViewPrice {
  readonly final?: ViewAmount | null;
  readonly regular?: ViewAmount | null;
}

export interface ProductViewAttribute {
  readonly name?: string | null;
  readonly label?: string | null;
  readonly value?: unknown;
}

export interface ProductViewImage {
  readonly url?: string | null;
  readonly label?: string | null;
  readonly roles?: readonly (string | null)[] | null;
}

export interface ProductViewOptionValue {
  readonly id?: string | null;
  readonly title?: string | null;
  readonly inStock?: boolean | null;
}

export interface ProductViewOption {
  readonly id?: string | null;
  readonly title?: string | null;
  readonly required?: boolean | null;
  readonly values?: readonly (ProductViewOptionValue | null)[] | null;
}

export interface ProductViewData {
  readonly __typename?: string;
  /** Interface fields: whether the view is sellable now (refineProduct reads them). */
  readonly inStock?: boolean | null;
  readonly addToCartAllowed?: boolean | null;
  readonly lowStock?: boolean | null;
  readonly id?: string | null;
  readonly sku?: string | null;
  readonly name?: string | null;
  readonly url?: string | null;
  readonly urlKey?: string | null;
  readonly shortDescription?: string | null;
  readonly attributes?: readonly (ProductViewAttribute | null)[] | null;
  readonly images?: readonly (ProductViewImage | null)[] | null;
  /** SimpleProductView only. */
  readonly price?: ViewPrice | null;
  /** ComplexProductView only. */
  readonly priceRange?: { readonly minimum?: ViewPrice | null; readonly maximum?: ViewPrice | null } | null;
  /** ComplexProductView only. */
  readonly options?: readonly (ProductViewOption | null)[] | null;
}

export interface Highlight {
  readonly attribute?: string | null;
  readonly value?: string | null;
  readonly matched_words?: readonly (string | null)[] | null;
}

export interface Bucket {
  readonly __typename?: string;
  readonly title?: string | null;
  readonly id?: string | null;
  readonly count?: number | null;
  readonly from?: number | null;
  readonly to?: number | null;
  readonly min?: number | null;
  readonly max?: number | null;
  readonly name?: string | null;
}

export interface Aggregation {
  readonly title?: string | null;
  readonly attribute?: string | null;
  readonly buckets?: readonly (Bucket | null)[] | null;
}

export interface ProductSearchItem {
  readonly product?: ProductInterfaceData | null;
  readonly productView?: ProductViewData | null;
  readonly highlights?: readonly (Highlight | null)[] | null;
}

export interface ProductSearchResponse {
  readonly total_count?: number | null;
  readonly page_info?: {
    readonly current_page?: number | null;
    readonly page_size?: number | null;
    readonly total_pages?: number | null;
  } | null;
  readonly items?: readonly (ProductSearchItem | null)[] | null;
  readonly facets?: readonly (Aggregation | null)[] | null;
  readonly suggestions?: readonly (string | null)[] | null;
  readonly related_terms?: readonly (string | null)[] | null;
}

/** The search itself; the customer group `context` is added by the caller from the scope. */
export interface ProductSearchArgs {
  readonly phrase: string;
  readonly filter?: readonly SearchClauseInput[];
  readonly sort?: readonly ProductSearchSortInput[];
  readonly current_page?: number;
  readonly page_size?: number;
}

export interface ProductSearchVariables extends Record<string, unknown> {
  readonly phrase: string;
  readonly filter?: readonly SearchClauseInput[];
  readonly sort?: readonly ProductSearchSortInput[];
  readonly current_page?: number;
  readonly page_size?: number;
  readonly context?: QueryContextInput;
}

export interface ProductSearchData {
  readonly productSearch?: ProductSearchResponse | null;
}

// ---- productSearch -------------------------------------------------------------------------------------------------

/** Catalog Service: `product` and `productView` per item, facets with every known bucket type. */
export const PRODUCT_SEARCH_CATALOG: GraphQLDocument<ProductSearchData, ProductSearchVariables> =
  defineDocument<ProductSearchData, ProductSearchVariables>(
    `
query LbProductSearch($phrase: String!, $filter: [SearchClauseInput!], $sort: [ProductSearchSortInput!], $current_page: Int, $page_size: Int, $context: QueryContextInput) {
  productSearch(phrase: $phrase, filter: $filter, sort: $sort, current_page: $current_page, page_size: $page_size, context: $context) {
    total_count
    page_info { current_page page_size total_pages }
    items {
      product {
        __typename sku name canonical_url
        price_range {
          minimum_price { regular_price { value currency } final_price { value currency } }
          maximum_price { regular_price { value currency } final_price { value currency } }
        }
      }
      productView {
        __typename id sku name url urlKey
        ... on SimpleProductView { price { final { amount { value currency } } regular { amount { value currency } } } }
        ... on ComplexProductView {
          priceRange {
            minimum { final { amount { value currency } } regular { amount { value currency } } }
            maximum { final { amount { value currency } } regular { amount { value currency } } }
          }
        }
      }
      highlights { attribute value matched_words }
    }
    facets {
      title attribute
      buckets {
        __typename title
        ... on ScalarBucket { id count }
        ... on RangeBucket { from to count }
        ... on StatsBucket { min max }
        ... on CategoryView { id name count }
      }
    }
  }
}`,
    { cache: 'search' },
  );

/** Live Search storefront endpoint: no `productView`, and only the bucket types it documents. */
export const PRODUCT_SEARCH_STOREFRONT: GraphQLDocument<ProductSearchData, ProductSearchVariables> =
  defineDocument<ProductSearchData, ProductSearchVariables>(
    `
query LbProductSearchStorefront($phrase: String!, $filter: [SearchClauseInput!], $sort: [ProductSearchSortInput!], $current_page: Int, $page_size: Int, $context: QueryContextInput) {
  productSearch(phrase: $phrase, filter: $filter, sort: $sort, current_page: $current_page, page_size: $page_size, context: $context) {
    total_count
    page_info { current_page page_size total_pages }
    items {
      product {
        __typename sku name canonical_url
        price_range {
          minimum_price { regular_price { value currency } final_price { value currency } }
          maximum_price { regular_price { value currency } final_price { value currency } }
        }
      }
      highlights { attribute value matched_words }
    }
    facets {
      title attribute
      buckets {
        __typename title
        ... on ScalarBucket { id count }
        ... on RangeBucket { from to count }
        ... on StatsBucket { min max }
      }
    }
  }
}`,
    { cache: 'search' },
  );

/**
 * Commerce Optimizer (ADR-0013, every field to-verify): `productView` only, no `product`, no `highlights`, no
 * `context` (a catalog view, price book and policies take the place of a customer group). Facet bucket types are the
 * ones Catalog Service documents, minus `CategoryView`.
 */
export const PRODUCT_SEARCH_OPTIMIZER: GraphQLDocument<ProductSearchData, ProductSearchVariables> =
  defineDocument<ProductSearchData, ProductSearchVariables>(
    `
query LbProductSearchOptimizer($phrase: String!, $filter: [SearchClauseInput!], $sort: [ProductSearchSortInput!], $current_page: Int, $page_size: Int) {
  productSearch(phrase: $phrase, filter: $filter, sort: $sort, current_page: $current_page, page_size: $page_size) {
    total_count
    page_info { current_page page_size total_pages }
    items {
      productView {
        __typename id sku name url urlKey
        ... on SimpleProductView { price { final { amount { value currency } } regular { amount { value currency } } } }
        ... on ComplexProductView {
          priceRange {
            minimum { final { amount { value currency } } regular { amount { value currency } } }
            maximum { final { amount { value currency } } regular { amount { value currency } } }
          }
        }
      }
    }
    facets {
      title attribute
      buckets {
        __typename title
        ... on ScalarBucket { id count }
        ... on RangeBucket { from to count }
        ... on StatsBucket { min max }
      }
    }
  }
}`,
    { cache: 'search' },
  );

/** The cheapest Commerce Optimizer search: the count and the first SKUs (whoami). */
export const PRODUCT_PROBE_OPTIMIZER: GraphQLDocument<ProductSearchData, ProductSearchVariables> =
  defineDocument<ProductSearchData, ProductSearchVariables>(
    `
query LbProductProbeOptimizer($phrase: String!, $filter: [SearchClauseInput!], $page_size: Int) {
  productSearch(phrase: $phrase, filter: $filter, page_size: $page_size) {
    total_count
    items {
      productView {
        __typename sku url
        ... on SimpleProductView { price { final { amount { value currency } } } }
      }
    }
  }
}`,
    { cache: 'search' },
  );

// ---- listing scan ------------------------------------------------------------------------------------------------

const LISTING_PRICE_RANGE = `
        price_range {
          minimum_price { regular_price { value currency } final_price { value currency } }
          maximum_price { regular_price { value currency } final_price { value currency } }
        }`;

/**
 * The fields a quality scan reads per listed product: price, image, URL and stock. Not `visibility`: the service answers
 * null and one error per product when it is selected (docs/RESEARCH.md §3), so the scan filters on it instead.
 */
export const LISTING_SCAN_CATALOG: GraphQLDocument<ProductSearchData, ProductSearchVariables> =
  defineDocument<ProductSearchData, ProductSearchVariables>(
    `
query LbListingScan($phrase: String!, $filter: [SearchClauseInput!], $sort: [ProductSearchSortInput!], $current_page: Int, $page_size: Int, $context: QueryContextInput) {
  productSearch(phrase: $phrase, filter: $filter, sort: $sort, current_page: $current_page, page_size: $page_size, context: $context) {
    total_count
    page_info { current_page page_size total_pages }
    items {
      product {
        __typename sku name canonical_url image { url }${LISTING_PRICE_RANGE}
      }
      productView {
        __typename id sku name url urlKey inStock
        images { url }
        ... on SimpleProductView { price { final { amount { value currency } } regular { amount { value currency } } } }
        ... on ComplexProductView {
          priceRange {
            minimum { final { amount { value currency } } regular { amount { value currency } } }
            maximum { final { amount { value currency } } regular { amount { value currency } } }
          }
        }
      }
    }
  }
}`,
    { cache: 'search' },
  );

/** The storefront endpoint has no `productView`: no stock and no visibility, only price, image and URL. */
export const LISTING_SCAN_STOREFRONT: GraphQLDocument<ProductSearchData, ProductSearchVariables> =
  defineDocument<ProductSearchData, ProductSearchVariables>(
    `
query LbListingScanStorefront($phrase: String!, $filter: [SearchClauseInput!], $sort: [ProductSearchSortInput!], $current_page: Int, $page_size: Int, $context: QueryContextInput) {
  productSearch(phrase: $phrase, filter: $filter, sort: $sort, current_page: $current_page, page_size: $page_size, context: $context) {
    total_count
    page_info { current_page page_size total_pages }
    items {
      product {
        __typename sku name canonical_url image { url }${LISTING_PRICE_RANGE}
      }
    }
  }
}`,
    { cache: 'search' },
  );

// ---- search suggestions ----------------------------------------------------------------------------------------------

/** What the search popover shows for a partial phrase: suggestions, related terms and the first few products. */
export const SEARCH_SUGGESTIONS_CATALOG: GraphQLDocument<ProductSearchData, ProductSearchVariables> =
  defineDocument<ProductSearchData, ProductSearchVariables>(`
query LbSearchSuggestions($phrase: String!, $page_size: Int, $context: QueryContextInput) {
  productSearch(phrase: $phrase, page_size: $page_size, context: $context) {
    total_count
    suggestions
    related_terms
    items {
      product {
        __typename sku name canonical_url
        price_range {
          minimum_price { regular_price { value currency } final_price { value currency } }
          maximum_price { regular_price { value currency } final_price { value currency } }
        }
      }
      productView {
        __typename id sku name url urlKey
        ... on SimpleProductView { price { final { amount { value currency } } regular { amount { value currency } } } }
        ... on ComplexProductView {
          priceRange {
            minimum { final { amount { value currency } } regular { amount { value currency } } }
            maximum { final { amount { value currency } } regular { amount { value currency } } }
          }
        }
      }
    }
  }
}`);

/** The same for the Live Search storefront endpoint: no `productView`. */
export const SEARCH_SUGGESTIONS_STOREFRONT: GraphQLDocument<ProductSearchData, ProductSearchVariables> =
  defineDocument<ProductSearchData, ProductSearchVariables>(`
query LbSearchSuggestionsStorefront($phrase: String!, $page_size: Int, $context: QueryContextInput) {
  productSearch(phrase: $phrase, page_size: $page_size, context: $context) {
    total_count
    suggestions
    related_terms
    items {
      product {
        __typename sku name canonical_url
        price_range {
          minimum_price { regular_price { value currency } final_price { value currency } }
          maximum_price { regular_price { value currency } final_price { value currency } }
        }
      }
    }
  }
}`);

/** One query of a search quality check: the count, the SKUs in rank order and the suggestions. Both APIs. */
export const CHECK_SEARCH_QUERY: GraphQLDocument<ProductSearchData, ProductSearchVariables> = defineDocument<
  ProductSearchData,
  ProductSearchVariables
>(
  `
query LbCheckSearchQuery($phrase: String!, $filter: [SearchClauseInput!], $current_page: Int, $page_size: Int, $context: QueryContextInput) {
  productSearch(phrase: $phrase, filter: $filter, current_page: $current_page, page_size: $page_size, context: $context) {
    total_count
    suggestions
    items {
      product { sku }
    }
  }
}`,
  { cache: 'search' },
);

export interface ProductsBySkuData {
  readonly products?: readonly (ProductViewData | null)[] | null;
}

export interface ProductsBySkuVariables extends Record<string, unknown> {
  readonly skus: readonly string[];
}

/**
 * Products read directly by SKU with their full view (attributes, images, options). Catalog Service only. Unlike a
 * search, this finds products that searches do not return (not visible individually, not in Search or Catalog).
 */
export const PRODUCTS_BY_SKU: GraphQLDocument<ProductsBySkuData, ProductsBySkuVariables> = defineDocument<
  ProductsBySkuData,
  ProductsBySkuVariables
>(
  `
query LbProductsBySku($skus: [String]) {
  products(skus: $skus) {
    __typename id sku name url urlKey inStock shortDescription
    attributes { name label value }
    images { url label roles }
    ... on SimpleProductView { price { final { amount { value currency } } regular { amount { value currency } } } }
    ... on ComplexProductView {
      priceRange {
        minimum { final { amount { value currency } } regular { amount { value currency } } }
        maximum { final { amount { value currency } } regular { amount { value currency } } }
      }
      options { id title required values { id title } }
    }
  }
}`,
  { cache: 'search' },
);

/** Only the count and the SKUs: the cheapest probe (whoami, diagnostics). */
export const PRODUCT_PROBE: GraphQLDocument<ProductSearchData, ProductSearchVariables> = defineDocument<
  ProductSearchData,
  ProductSearchVariables
>(
  `
query LbProductProbe($phrase: String!, $filter: [SearchClauseInput!], $sort: [ProductSearchSortInput!], $current_page: Int, $page_size: Int, $context: QueryContextInput) {
  productSearch(phrase: $phrase, filter: $filter, sort: $sort, current_page: $current_page, page_size: $page_size, context: $context) {
    total_count
    items {
      product {
        sku canonical_url
        price_range { minimum_price { final_price { value currency } } }
      }
    }
  }
}`,
  { cache: 'search' },
);

// ---- attributeMetadata ---------------------------------------------------------------------------------------------

export interface AttributeMetadataEntry {
  readonly attribute?: string | null;
  readonly label?: string | null;
  readonly numeric?: boolean | null;
}

export interface AttributeMetadataData {
  readonly attributeMetadata?: {
    readonly sortable?: readonly (AttributeMetadataEntry | null)[] | null;
    readonly filterableInSearch?: readonly (AttributeMetadataEntry | null)[] | null;
  } | null;
}

export const ATTRIBUTE_METADATA: GraphQLDocument<
  AttributeMetadataData,
  Record<string, never>
> = defineDocument<AttributeMetadataData, Record<string, never>>(
  `
query LbAttributeMetadata {
  attributeMetadata {
    sortable { attribute label numeric }
    filterableInSearch { attribute label numeric }
  }
}`,
  { cache: 'metadata' },
);

// ---- refineProduct and variants (Catalog Service) ------------------------------------------------------------------

export interface RefineProductVariables extends Record<string, unknown> {
  readonly sku: string;
  readonly optionIds: readonly string[];
}

export interface RefineProductData {
  readonly refineProduct?: ProductViewData | null;
}

export const REFINE_PRODUCT: GraphQLDocument<RefineProductData, RefineProductVariables> = defineDocument<
  RefineProductData,
  RefineProductVariables
>(
  `
query LbRefineProduct($sku: String!, $optionIds: [String!]!) {
  refineProduct(sku: $sku, optionIds: $optionIds) {
    __typename id sku name url urlKey inStock addToCartAllowed lowStock
    attributes { name label value }
    ... on SimpleProductView { price { final { amount { value currency } } regular { amount { value currency } } } }
    ... on ComplexProductView {
      priceRange {
        minimum { final { amount { value currency } } regular { amount { value currency } } }
        maximum { final { amount { value currency } } regular { amount { value currency } } }
      }
      options { id title required values { id title inStock } }
    }
  }
}`,
  { cache: 'search' },
);

export interface VariantsVariables extends Record<string, unknown> {
  readonly sku: string;
  readonly optionIds?: readonly string[];
  readonly pageSize?: number;
  readonly cursor?: string;
}

export interface VariantsData {
  readonly variants?: {
    readonly variants?:
      | readonly ({
          readonly selections?: readonly (string | null)[] | null;
          readonly product?: ProductViewData | null;
        } | null)[]
      | null;
    readonly cursor?: string | null;
  } | null;
}

export const VARIANTS: GraphQLDocument<VariantsData, VariantsVariables> = defineDocument<
  VariantsData,
  VariantsVariables
>(
  `
query LbVariants($sku: String!, $optionIds: [String!], $pageSize: Int, $cursor: String) {
  variants(sku: $sku, optionIds: $optionIds, pageSize: $pageSize, cursor: $cursor) {
    variants {
      selections
      product {
        __typename sku name
        attributes { name label value }
        ... on SimpleProductView { price { final { amount { value currency } } regular { amount { value currency } } } }
      }
    }
    cursor
  }
}`,
  { cache: 'search' },
);

// ---- categories (Catalog Service) ----------------------------------------------------------------------------------

export interface CategoryViewData {
  readonly id?: string | null;
  readonly name?: string | null;
  readonly urlPath?: string | null;
  readonly urlKey?: string | null;
  readonly level?: number | null;
  readonly parentId?: string | null;
  readonly position?: number | null;
  readonly roles?: readonly (string | null)[] | null;
}

export interface CategoriesData {
  readonly categories?: readonly (CategoryViewData | null)[] | null;
}

/**
 * Every category of the store view the customer group may see, in one response (docs/RESEARCH.md: tens of thousands
 * of rows on a large catalog). It has a response cap of its own and is cached as metadata; `children` is left out
 * because `parentId` carries the same tree in fewer bytes.
 */
export const CATEGORIES_TREE: GraphQLDocument<CategoriesData, Record<string, never>> = defineDocument<
  CategoriesData,
  Record<string, never>
>(
  `
query LbCategories {
  categories {
    id
    name
    urlPath
    urlKey
    level
    parentId
    position
    roles
  }
}`,
  { cache: 'metadata', maxResponseBytes: 12 * 1024 * 1024 },
);
