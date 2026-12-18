# Phase 0 spike results: Live Search API

Fill in after running `probe.ts` against a sandbox. Record **behaviour only**: status codes, limits, header names,
error message shapes. Never record a store's identifiers, codes, attribute names or product data. When an answer
changes something in `docs/RESEARCH.md`, update its tag from *to-verify* to *verified (spike, YYYY-MM-DD)*.

| # | Question | Answer | Date | Follow-up |
|---|---|---|---|---|
| 1 | Is introspection allowed on Catalog Service and on search GraphQL? | Yes on both sandbox endpoints (Catalog Service 94 types, search 67). Production not checked | 2026-12-10 | Snapshots in `scripts/fixtures` contain only Adobe's standard types; `schema-contract.test.ts` validates every document against them |
| 2 | Does search GraphQL need `X-Api-Key` from a server-side caller? | Yes on both: HTTP 403 without it | 2026-12-10 | none |
| 3 | Page size ceiling; sort attributes accepted | 500 works; 1000 is refused with a GraphQL validation error, so the ceiling is between 501 and 1000 (500 assumed). `price` and `name` reorder results; `relevance` and `position` give the same order ASC and DESC on an empty-phrase browse without a category, as expected: nothing to rank | 2026-12-10 | `HARD_LIMITS.maxRows` 500 kept; the sort argument now says when relevance and position apply |
| 4 | Rate limits and 429 behaviour (Retry-After?) | 30 concurrent searches: all HTTP 200, no 429. The limit is above that; 429 shape not seen | 2026-12-10 | default concurrency 5 is conservative; keep |
| 5 | Edge-cache staleness window; legitimate cache-control option? | The response carries only content-encoding, content-type, date, server, transfer-encoding, vary and x-request-id: no cache, age, CDN or rate-limit headers. No client-side cache control exists; staleness, if any, is invisible | 2026-12-10 | troubleshooting guide: say there is no way to bypass a cache |
| 6 | `products(skus:)` and `categories` on Catalog Service | `products(skus:)` works with the storefront key (5 SKUs from a search → 5 rows) and returns `[ProductView]`, the same type as `productSearch` items' `productView` (schema snapshot). `categories` returns every category in one response (tens of thousands of rows, ~270 KB with ids only); the count changes with the customer-group header | 2026-12-10 | Done: `get_product` reads through `products(skus:)` (decision 4). Whether `products` applies customer-group restrictions is untested. A categories tool must cap rows and bytes |
| 7 | Does `productSearch` `context` or the customer-group header win when they conflict? | Not testable in this sandbox: no customer group has its own prices or product visibility, so the first 50 items and prices match guests for every group tried (the header does change `categories`). Closed as untested | 2026-12-10 (closed, untested) | The server always sends the same group hash in the header and in `context`, so the question cannot arise in its requests; a test locks this in. Retest if a catalog with group prices becomes available |
| 8 | Admin API (Phase 4): JWT signing; introspection of the admin GraphQL for synonyms and rules | Moved to its own spike: `spikes/livesearch-admin/` (P0-04) | 2026-12-18 | ADR for the admin group (P7-01) |

## Notes

- 2026-12-10, first run (sandbox endpoints): every `productSearch` failed with "Merchant registry not found" for the
  environment id, while `products(skus:)` and `categories` returned 0 rows without errors. The id is not registered
  on the endpoint used; answers to 3, 5, 6 and 7 from that run are not valid. Rerun with the other
  `LB_LIVE_ENVIRONMENT`.
- 2026-12-10, second run (production endpoints): every request with the key got HTTP 403. The key is not valid on
  production, so it is a sandbox key; with the first run, the key and the environment id belong to different
  environments. Rerun with a matching pair.
- 2026-12-10, third run (matching sandbox key and environment id): searches work. Results above.
- The search endpoint rejects a duplicated `Content-Type` (`application/json, application/json`) with HTTP 415 before
  checking the key; Catalog Service accepts it.

