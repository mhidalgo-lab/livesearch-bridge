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
| A data space without an index on the gateway it is asked through answers `productSearch` with the error `No index was found for this request`, while the schema and other fields still answer. | verified (2026-12-23) |
| The services are read through a storefront API key (`X-Api-Key`), which storefronts send from the browser: it identifies the caller rather than granting secret access. We still treat it as a secret. Both endpoints answer HTTP 403 without it. | verified on sandbox (spike, 2026-12-10) |
| An admin GraphQL behind the Commerce Services gateway manages synonyms, rules, facets and search analytics. It takes the Services Connector key pair, not the storefront key. Adobe's public documentation describes that key pair (a public API key and a private key from the Commerce account) but not the admin API itself ([Commerce Services Connector](https://experienceleague.adobe.com/en/docs/commerce/user-guides/integration-services/saas)). Details in [Admin API](#admin-api). | verified (spike, 2026-12-20) |
| Introspection is allowed on both sandbox endpoints. Production not yet known. | verified on sandbox (spike, 2026-12-10) |

## Admin API

Observed by the admin spike (P0-04, `spikes/livesearch-admin/RESULTS.md`); not publicly documented, so each fact may
change without notice.

| Fact | Tag |
|---|---|
| Endpoint: `POST https://commerce.adobe.io/search-admin/graphql`. The `commerce-beta.adobe.io` gateway serves the same schema at the same path. Which gateway answers with data depends on the key pair the data space was registered with, not on whether the space is for testing. | verified (spike, 2026-12-20) |
| Credential: the Services Connector key pair. Each request carries the API key (`x-api-key`), the data space (`magento-environment-id`) and an RS256 JWT signed with the private key, sent as is in `x-gw-signature`. The JWT is not exchanged for an access token. Without the signature the gateway answers HTTP 403 with an empty body. | verified (spike, 2026-12-20) |
| The gateway checks the signature against the public key registered for the API key, and `exp` when present; it sets no maximum lifetime and does not check the other claims. Clients should still sign short-lived tokens (Commerce uses five minutes) with the claims Commerce sends, since unchecked claims may become checked. | verified (spike, 2026-12-20) |
| Every admin query also needs the store scope headers (`Magento-Website-Code`, `Magento-Store-Code`, `Magento-Store-View-Code`); a missing one is a validation error on HTTP 200. | verified (spike, 2026-12-20) |
| The key pair can write (11 mutations: synonyms, search rules, category rules, facets, query and store configuration) and no read-only credential exists. | verified by introspection (spike, 2026-12-20); four mutations verified by the write spike (2026-12-22) |
| The key pair reaches every data space of its Commerce project: the environment id selects a space and does not limit access. A wrong environment id passes the gateway and fails per field (`Unknown environment`) on HTTP 200. | verified (spike, 2026-12-20) |
| Reads: synonym groups (whole list, no paging); search rules (whole list) and category rules by path; facet configuration in two forms, an older whole list and a paged one by store view; attribute metadata; query and store configuration. | verified (spike, 2026-12-20) |
| Writes: `synonyms` and `queryRules` **replace the whole list** of the store view (what the list leaves out is deleted; an empty list clears it) and answer `OK` only. There is no version, ETag or other concurrency check, so a stale list erases somebody else's change. The caller chooses the id of a new item and it is kept. A read right after shows the change. | verified (write spike, 2026-12-22) |
| The service fills defaults in on a write: a search rule sent without them reads back with `slot: -1`, `notes: ""`, `rankingBoost: 5` and `trendingWindow: THREE`; a category rule with `slot: 0` and `rankingBoost: 5`. | verified (write spike, 2026-12-22) |
| `categoryRule` creates or updates the one rule of a category (with `ruleId` it keeps the id) and `deleteCategoryRule(categoryId)` deletes it. A category rule has no status: it is live as soon as it is saved. `categoryRuleDetail` takes the id path (`1/2/10`), not the URL path, and is null for a category without a rule. `categoryRules` always returns every category (6.4 MB for 22,000); after a delete only `ruleUpdated` stays set. How rules inherited through `applyToSubcategories` behave on a write is not known. | verified (write spike, 2026-12-22; paths and size 2026-12-25), inheritance to-verify |
| A synonym group's `type` decides how it reads: an `EQUIVALENT` group may have an anchor, which is then one more word of the group and is not repeated in its terms. | verified (write spike, 2026-12-22) |
| The write tools work end to end on a testing data space (2026-12-22): create, update, delete and undo of a synonym group and of an `INACTIVE` search rule, with every write read back as sent and the lists equal to a saved copy afterwards. A rule schedule is accepted as ISO date-times and can be removed again by leaving `timeframe` out. | verified (P8-08, 2026-12-22) |
| The tools also work on what is live (2026-12-23, same data space, invented phrases and SKUs): a search rule was enabled, updated, disabled and deleted, and a leaf category's rule was created, replaced and deleted, with undo of the update, the disabling, the replacement and the deletion. Every write was read back as sent. Deleting the enabled rule was refused by the tool, as designed. Afterwards the lists equalled a saved copy, except for the category's `ruleUpdated` time. | verified (P8-08, 2026-12-23) |
| Not verified: the effect of a rule on real results (the checks used SKUs that do not exist), whether pin positions count from 0 or 1, and how category rules with `applyToSubcategories` behave. | to-verify |
| Whether `queryRules` lists the default rule (`defaultQueryRule`), and so whether replacing the list could drop it, is not known: the testing data space had none. | to-verify |
| Search analytics: one query returns a summary (unique searches, click-through, conversion, zero-results rate, average click position), popular results, zero-result queries and unique searches, as aggregates over a required time window. Data is kept for about twelve months; a window of one day is `start: D, end: D+1`. | verified (spike, 2026-12-20) |
| Catalog sync status is not exposed by the admin GraphQL; the tool is dropped (P7-08). | verified (spike, 2026-12-20) |
| No rate-limit headers and no HTTP 429 in about 30 requests. Bad signature, wrong key pair, expired token and a missing signature all get the same HTTP 403 (`External validator not allowed`), which does not say which check failed. | verified (spike, 2026-12-20) |

### Admin deep links (P7-09)

| Fact | Tag |
|---|---|
| The paths of the Live Search pages in the Commerce admin (synonyms, search rules, category rules, facets) are not documented publicly. The bridge links to `{adminUrl}/live_search/{synonyms, rules, category_rules, facets}` and, for a search rule, to `.../rules/edit/id/{id}`, a guess that follows the usual admin edit-by-id convention. | to-verify |
| A Commerce admin that uses secret keys in URLs may send a link without its key to the dashboard or an "invalid key" page. The bridge cannot build a key, so a link may land on the admin's start page. | to-verify |
| Whether category rules and facets can be opened by id is unknown, so only search rules get a record link; synonym groups, category rules and facets get the page link only. | to-verify |

The bridge builds every link from the configured `adminUrl` plus these fixed paths; an upstream id is added only as one
`encodeURIComponent` segment and only in structured content. When the real paths are known, `PAGES` in
`packages/core/src/livesearch/admin-links.ts` is the one place to change.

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
| `productSearch` also returns `suggestions` and `related_terms` (both `[String]` in both schema snapshots). On a testing data space Catalog Service filled `suggestions` for a two-letter phrase. `get_search_suggestions` reads them with one request and says so when they come back empty. | `suggestions` on Catalog Service verified (2026-12-23); `related_terms` and the `search` API kind to-verify |
| Facet buckets are a union: `ScalarBucket` (title, count), `RangeBucket` (from, to, count), `StatsBucket` (min, max), and on Catalog Service `CategoryView` for the `categories` facet: `title` is the URL path, and `id`, `name` and `count` come back too. The public reference says `CategoryBucket` replaces it, but the service does not know that type. | `CategoryView` verified on sandbox (2026-12-25); the rest to-verify |
| Several categories can have the same URL path, each with its own bucket (same `title`, other `id`). A filter on `categories` with the path matches the products of all of them; `categoryIds` picks one. | verified on sandbox (2026-12-25) |
| `productView.visibility` is in the schema but cannot be read: it comes back null with one or two errors per product (`Unknown type '_Any'`), in `productSearch` and in `products(skus:)`. A filter on `visibility` works. | verified on sandbox (2026-12-25) |
| A synonym also acts inside a longer phrase: with two words as equivalents, a phrase with either one finds the same number of products. | verified on sandbox (2026-12-25) |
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

## Commerce Optimizer (catalog views)

Adobe Commerce Optimizer serves a composable catalog through "Merchandising Services". Nothing here was observed:
there is no sandbox for it yet (spike P2-10). Compared with the sections above, the scope is a catalog view, not a
website, store and store view.

| Fact | Source | Tag |
|---|---|---|
| Merchandising Services GraphQL endpoint pattern: `https://{region}-{environment}.api.commerce.adobe.com/{tenantId}/graphql`. The environment part appears only for sandboxes (`na1-sandbox`). The tenant id is the instance id and is part of the path, not a header. Only region `na1` is named; sandboxes exist in North America only. No production example is given. | [Using the API](https://developer.adobe.com/commerce/services/optimizer/merchandising-services/using-the-api) | to-verify |
| `AC-View-ID` (catalog view id) is the one required scope header. It replaces the website, store and store view codes. | same | to-verify |
| `AC-Price-Book-ID` is optional and picks the prices. Without it the service uses the price book `main`, in US dollars. A price book id selects prices; it does not restrict access. | same; [Price books](https://experienceleague.adobe.com/en/docs/commerce/optimizer/setup/pricebooks) | to-verify |
| `AC-Policy-{name}` headers are optional and repeatable. A policy is a data access filter on product attributes (for example a brand). It narrows what the view returns. | same; [Policies](https://experienceleague.adobe.com/en/docs/commerce-learn/adobe-commerce-optimizer/composable-catalog-data-model/learn-about-ccdm-policies) | to-verify |
| No `X-Api-Key` and no other authentication is needed for a public catalog view. | same | to-verify |
| A private catalog view needs `AC-Catalog-View-Access-Token`: a JWT signed (RS256) with a key registered on the view. The service accepts up to three keys per view and applies key changes within about five minutes. Failures are GraphQL errors, with `x-commerce-exception: access-key-invalid`. A private view can use only one price book. | [Private catalog view](https://experienceleague.adobe.com/en/docs/commerce/optimizer/setup/private-catalog-view) | to-verify |
| Catalog protection covers catalog and search data only, not cart, checkout or orders. | same | to-verify |
| A catalog view combines which products it exposes (policies), which catalog source feeds it (locale and store-view data map to a catalog source) and which price books it may use. Views are public by default. | [Catalog views](https://experienceleague.adobe.com/en/docs/commerce/optimizer/setup/catalog-view) | to-verify |
| Query fields in the Merchandising GraphQL reference: `attributeMetadata`, `categoryTree`, `navigation`, `productSearch`, `products(skus)`, `refineProduct`, `searchCategory`, `variants`, `recommendationsByUnitIds`, `recommendationsByUnits`, `payByLinkCart`. Catalog Service has no `categoryTree`, `navigation`, `searchCategory`, `recommendationsByUnits` or `payByLinkCart`; it has `categories`. | [Merchandising API reference](https://developer.adobe.com/commerce/services/_includes/autogenerated/merchandising-api); Catalog Service from our introspection snapshot | to-verify (Optimizer side) |
| `productSearch` takes `phrase`, `filter`, `sort`, `current_page`, `page_size` and `context`, as on Catalog Service. Whether `productView` has the same fields is not confirmed. | same | to-verify |
| `categoryTree` and `navigation` take a `family` (a category family), `searchCategory` a search term; some of these are limited to certain deployments. | same | to-verify |
| The Optimizer GraphQL reference describes the API as built for backend applications, over one base catalog filtered into custom catalogs. | [Using the API](https://developer.adobe.com/commerce/services/optimizer/merchandising-services/using-the-api) | to-verify |
| Whether introspection is allowed, what a missing or wrong `AC-View-ID` returns, rate limits and edge caching are not documented in the pages read. | n/a | to-verify |

### What the code assumes (P2-11, ADR-0013)

Built before any sandbox check, so each line below is still to-verify and a check that contradicts it reopens the ADR.

- Host `https://{region}[-sandbox].api.commerce.adobe.com/{tenantId}/graphql`: region from the closed list (`na1`
  only), `production` has no environment part (never seen in a source), tenant id validated. Method POST, JSON body.
- Headers: `AC-View-ID` always; `AC-Price-Book-ID` and `AC-Policy-{name}` when configured. No `X-Api-Key` and none of
  the `Magento-*` headers.
- `productSearch(phrase, filter, sort, current_page, page_size)` with `total_count`, `page_info`, `items { productView }`
  and `facets { title attribute buckets }` (scalar, range and stats buckets). Assumed: no `product` per item, no
  `highlights`, no `context` argument. Customer group does not apply.
- `products(skus)`, `attributeMetadata`, `refineProduct` and `variants` are sent with the same selections as for
  Catalog Service. The field sets of `productView` and its price, option and image types are assumed to match.
- Not used: `categoryTree`, `navigation`, `searchCategory` (so `list_categories` and category names are refused or
  used as a path), search suggestions and `related_terms` (field not confirmed), `recommendationsByUnits`.
- A wrong `AC-View-ID`, a private view and introspection behaviour are unknown: they surface as an upstream error
  (`LB_UPSTREAM_FORBIDDEN`, `LB_UPSTREAM_ERROR`), never as an empty result.
- The two new documents are validated against the Catalog Service snapshot as a proxy until an Optimizer snapshot exists.

## Product recommendations

Spike P2-12. The first two rows come from our own introspection snapshot of Catalog Service
(`scripts/fixtures/catalog-service-schema.json.gz`, taken on the sandbox, 2026-12-10); the rest is documentation.

| Fact | Source | Tag |
|---|---|---|
| Catalog Service exposes `recommendations(cartSkus, category, currentSku, currentProduct, pageType, userPurchaseHistory, userViewHistory): Recommendations` and `recommendationsByUnitIds(unitIds!, currentSku, currentProduct, userPurchaseHistory, userViewHistory, cartSkus): Recommendations`. | introspection snapshot | verified in the schema (spike, 2026-12-10); responses to-verify |
| Types: `Recommendations { results: [RecommendationUnit], totalResults }`; `RecommendationUnit { unitId, unitName, typeId, storefrontLabel, pageType, displayOrder, totalProducts, productsView: [ProductView], userError }`. `ProductView` carries `rank`, `score` and `queryType` (the same type search returns). `PageType` is `CMS, Cart, Category, Checkout, PageBuilder, Product`. | introspection snapshot | verified in the schema (spike, 2026-12-10) |
| Inputs: `currentProduct { sku, price }`, `userPurchaseHistory [{ date, items: [String] }]`, `userViewHistory [{ date, sku }]`. The history is supplied by the caller. The service does not look up a shopper. | introspection snapshot; [recommendations query](https://developer.adobe.com/commerce/webapi/graphql/schema/product-recommendations/queries/recommendations) | verified in the schema; meaning to-verify |
| The `recommendations` query goes through the storefront gateway and needs Product Recommendations and Catalog Service (2.2.0 or later). It does not support `alternateEnvironmentId`. The page spells some names inconsistently (`PurchasedHistory`, `cartSKUs`); the schema is the reference. | [recommendations query](https://developer.adobe.com/commerce/webapi/graphql/schema/product-recommendations/queries/recommendations) | to-verify |
| `recommendationsByUnitIds` takes ids of units configured in the Admin; the Recommendations storefront drop-in calls it. A unit that cannot be resolved (for example a missing `currentSku`) returns a `userError` string. | [Merchandising API reference](https://developer.adobe.com/commerce/services/_includes/autogenerated/merchandising-api); [drop-in functions](https://experienceleague.adobe.com/en/tools/commerce-storefront/dropins/recommendations/functions/) | to-verify |
| The same two unit queries exist in the Commerce Optimizer API, plus `recommendationsByUnits(selector)`. There the view header gives the scope. | [Merchandising API reference](https://developer.adobe.com/commerce/services/_includes/autogenerated/merchandising-api) | to-verify |
| Limits: up to 50 active units per page type (Home, Category, Product Detail, Cart, Confirmation); 5 products per unit by default, up to 20. | [Boundaries and limits](https://experienceleague.adobe.com/en/docs/commerce/product-recommendations/boundaries-limits) | to-verify |
| Types that depend on shopper behaviour (views, add to cart, purchases) return little on new or low-traffic stores. Most viewed and Visual similarity do not depend on it in the same way. With cookie restriction on, behaviour is not collected until the shopper accepts. | same | to-verify |
| The storefront key is expected to be enough, since the schema sits on the same endpoint and the drop-in runs in the browser. Not tried: the sandbox has no units configured that we know of, and unit ids are not listed by any query. | n/a | to-verify |
| The documentation does not say how often units refresh or how the models are trained, so "why is this product here" cannot be answered from the unit alone. The `score`, `rank` and `queryType` (primary or backup query) fields hint at it. | same | to-verify |
