# Live Search platform research

What this project assumes about Adobe Live Search and Catalog Service, in our own words, with public sources. Each
fact is tagged:

- **verified (how, date)**: observed against a real service, or confirmed by the spike;
- **to-verify**: from public documentation or common knowledge, not yet observed. Code handles these defensively.

Public documentation: the Live Search and Catalog Service GraphQL references on developer.adobe.com
(`/commerce/services/graphql/`) and the Live Search guide on Experience League (`/en/docs/commerce/live-search/`).

## Services and endpoints

| Fact | Tag |
|---|---|
| Catalog Service GraphQL: `https://catalog-service.adobe.io/graphql`, sandbox `https://catalog-service-sandbox.adobe.io/graphql`. Serves `productSearch`, `attributeMetadata`, `products`, `refineProduct`, `variants`, `categories`. | to-verify |
| Live Search GraphQL: `https://commerce.adobe.io/search/graphql`, sandbox `https://commerce-beta.adobe.io/search/graphql`. Serves `productSearch` and `attributeMetadata`. | to-verify |
| The services are read through a storefront API key (`X-Api-Key`), which storefronts send from the browser: it identifies the caller rather than granting secret access. We still treat it as a secret. Both endpoints answer HTTP 403 without it. | verified on sandbox (spike, 2026-12-10) |
| An admin GraphQL behind the Commerce Services gateway manages synonyms, rules and facets, authenticated with a private key / JWT, not the storefront key. | to-verify (spike 8) |
| Introspection is allowed on both sandbox endpoints. Production not yet known. | verified on sandbox (spike, 2026-12-10) |

## Scope headers

| Header | Meaning | Tag |
|---|---|---|
| `Magento-Environment-Id` | The data space id (one per environment of a store; production and sandbox differ) | to-verify |
| `Magento-Website-Code` | Website code (default `base`) | to-verify |
| `Magento-Store-Code` | **Store (group) code** (default `main_website_store`), not the store view code: a common mistake | to-verify |
| `Magento-Store-View-Code` | Store view code (default `default`) | to-verify |
| `Magento-Customer-Group` | SHA-1 hex of the customer group id; not-logged-in is group `0`, whose hash is `b6589fc6ab0dc82cf12099d1c2d40ab994e8410c` | to-verify |
| `X-Api-Key` | Storefront API key; production keys do not work against sandbox hosts and vice versa | to-verify |

`productSearch` also takes `context: { customerGroup }`. Which wins when it disagrees with the header is untested (spike 7: the sandbox had no group-specific prices). livesearch-bridge always sends the same value in both, so the conflict never arises in its requests.

## productSearch

| Fact | Tag |
|---|---|
| Sorting by `price` and `name` reorders results; `relevance` only ranks with a phrase and `position` only orders within a category. | verified on sandbox (spike, 2026-12-10) |
| Arguments: `phrase` (empty string browses), `filter: [SearchClauseInput]` with `attribute` and one of `eq`, `in`, `range {from,to}`, `startsWith`, `contains`; `sort: [{attribute, direction}]`; `current_page`, `page_size`. | to-verify |
| Category browsing filters on `categoryPath` (URL path such as `men/tops`) or `categoryIds`; they are not interchangeable. | to-verify |
| System filter attributes include `price`, `visibility`, `inStock`, `categoryPath`, `categoryIds`; custom attributes must be *filterable in search* to filter. `attributeMetadata { filterableInSearch, sortable }` lists them. | to-verify |
| `visibility` values: `Catalog`, `Search`, `Catalog, Search`, `Not Visible Individually`. Search pages show items visible in Search; category pages show items visible in Catalog. | to-verify |
| Results: `total_count`, `items { product, productView, highlights }`, `facets`, `page_info`, `suggestions`, `related_terms`. | to-verify |
| Facet buckets are a union: `ScalarBucket` (title, count), `RangeBucket` (from, to, count), `StatsBucket` (min, max), and on Catalog Service a category view bucket. | to-verify |
| `productView: null` for an item means the view data is not indexed for this scope (or the scope is wrong); the response then carries an `errors` entry or `extensions.valueCompletion` warning about a non-nullable field. | to-verify |
| `page_size` 500 is accepted; 1000 is refused with a validation error. Deep paging limits not yet known. | verified on sandbox (spike, 2026-12-10) |
| Facets only appear for attributes configured as facets in the Live Search admin. | to-verify |

## Other queries

| Fact | Tag |
|---|---|
| `refineProduct(sku, optionIds)` resolves a configurable selection to a product or the remaining options. | to-verify |
| `variants(sku, optionIds, pageSize, cursor)` lists variants with cursor paging. | to-verify |
| `products(skus:)` reads products directly by SKU on Catalog Service with the storefront key and returns the same `ProductView` type as `productSearch`. It returns products that searches do not. Whether it applies customer-group restrictions is not known. | verified on sandbox and in the schema (spike, 2026-12-10); group restrictions to-verify |
| `categories` returns every category of the store view in one response, filtered by the customer-group header (category permissions); a large catalog can return tens of thousands of rows. | verified on sandbox (spike, 2026-12-10) |
| A `CategoryView` carries `id`, `name`, `urlPath`, `urlKey`, `level`, `parentId`, `position` and `roles` (schema snapshot). `urlPath` is the value a `categoryPath` filter takes; the root category has no `urlPath`. | to-verify (fields from the snapshot; the `urlPath` match is not checked on a sandbox) |
| With names, paths and levels, one `categories` response is roughly ten times the ids-only size measured in the spike, so a few MB on a large catalog. The server reads it with a 12 MiB cap and keeps at most 50 000 rows. | to-verify |

## Operations

| Fact | Tag |
|---|---|
| Catalog changes reach the services through an export/sync pipeline; a change can take minutes or longer to appear. | to-verify |
| Responses may be cached at the edge; a search can show stale data for a while after a sync. Responses carry no cache, age, CDN or rate-limit headers, so staleness cannot be detected or bypassed by a client. | headers verified on sandbox (spike, 2026-12-10); staleness to-verify |
| An environment id that is not registered on the endpoint in use makes every `productSearch` fail with "Merchant registry not found", while `products` and `categories` just return nothing. | verified on sandbox (spike, 2026-12-10) |
| 30 concurrent searches from one client all succeed; the rate limit is above that. The shape of a 429 and `Retry-After` are not documented in detail. | partly verified on sandbox (spike, 2026-12-10) |
| Prices are per customer group; a group without exported prices shows no price rather than the guest price. | to-verify |
