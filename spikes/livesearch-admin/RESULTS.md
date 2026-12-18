# P0-04 spike results: admin API

Fill in after running `discover.ts` and `probe.ts` (see `README.md`). Record **behaviour only**: hosts, header
names, status codes, error shapes, field and type names from Adobe's schema, limits. Never record a store's
identifiers, keys, codes, attribute names or data. When an answer changes `docs/RESEARCH.md`, update its tag from
*to-verify* to *verified (spike, YYYY-MM-DD)*.

| # | Question | Answer | Date | Follow-up |
|---|---|---|---|---|
| 1 | Which host and path serve the admin surface (synonyms, rules, facets)? Sandbox and production? | | | |
| 2 | Which credential does it take: the storefront key, the Services Connector key pair (API key + private key), an IMS token, or a session-bound token from the Commerce admin? | | | |
| 3 | If signed: algorithm, header name, claim names, lifetime; is the JWT exchanged for an access token first? | | | |
| 4 | Is introspection allowed? | | | |
| 5 | Read operations for synonyms (list, one, paging) | | | |
| 6 | Read operations for merchandising rules (search and category rules; conditions, actions, schedule, status) | | | |
| 7 | Read operations for facet configuration (facetable attributes, order, display) | | | |
| 8 | Read operations for search performance / analytics (top queries, zero-results, click-through); time ranges | | | |
| 9 | Catalog sync status (last sync, feed status, errors) | | | |
| 10 | Rate limits, 429 shape, `Retry-After`; response headers (names only) | | | |
| 11 | Error shapes: bad signature, expired token, wrong environment, missing header | | | |
| 12 | Can the credential write? (Read the mutation list only; never call one.) Does a read-only credential exist? | | | |

## Notes

- Record each run's date, which environment (sandbox or production, never its id), and anything that blocked a step.
