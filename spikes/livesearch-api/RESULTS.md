# Phase 0 spike results: Live Search API

Fill in after running `probe.ts` against a sandbox. Record **behaviour only**: status codes, limits, header names,
error message shapes. Never record a store's identifiers, codes, attribute names or product data. When an answer
changes something in `docs/RESEARCH.md`, update its tag from *to-verify* to *verified (spike, YYYY-MM-DD)*.

| # | Question | Answer | Date | Follow-up |
|---|---|---|---|---|
| 1 | Is introspection allowed on Catalog Service and on search GraphQL? | | | If yes: `pnpm schema:snapshot` and a contract test on every document |
| 2 | Does search GraphQL need `X-Api-Key` from a server-side caller? | | | `whoami` hint text |
| 3 | Page size ceiling; sort attributes accepted | | | `HARD_LIMITS`, `SYSTEM_SORT_ATTRIBUTES` |
| 4 | Rate limits and 429 behaviour (Retry-After?) | | | ADR-0009 retry policy |
| 5 | Edge-cache staleness window; legitimate cache-control option? | | | troubleshooting guide |
| 6 | `products(skus:)` and `categories` on Catalog Service | | | possible cheaper `get_product` |
| 7 | Does `productSearch` `context` or the customer-group header win when they conflict? | | | `scopeHeaders` / documents |
| 8 | Admin API (Phase 4): JWT signing; introspection of the admin GraphQL for synonyms and rules | | | ADR for the admin group |

## Notes

