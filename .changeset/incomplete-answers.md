---
'livesearch-bridge': minor
---

Incomplete answers from Live Search are reported as unknown instead of as a definite result:

- `diagnose_product_visibility` and `diagnose_facet` no longer report "not indexed" or "no facet" when the result did not
  come back.
- `check_search_queries` has a new query status `unknown`, a count `unknown`, and `expected[].unknown`.
- `compare_search_scopes` and `check_search_queries` count products that came back empty, so the ones after them keep their
  real position. `compare_search_scopes` shows `?` where an incomplete answer cannot tell.
- `whoami` says `incomplete` when Live Search answers without a usable result.
- Missing attribute metadata or a missing category tree is an error, not an empty list.
