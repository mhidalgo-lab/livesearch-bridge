---
'livesearch-bridge': patch
---

- `compare_search_scopes` no longer reports a product as "only there" when the other list was cut before its end. Such a
  product has a cell like `>20` and is counted in the new `totals[].unconfirmed`; `onlyHere` holds what is certain.
- The `compare-search-scopes` prompt asks for more results before it calls a product missing.
- The `investigate-facet` prompt and `diagnose_facet` no longer say that the facet configuration cannot be read when an
  admin credential allows it.
