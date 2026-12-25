---
'livesearch-bridge': patch
---

Fixes from testing against a real data space:

- Category facet buckets now have their count, name and id (`get_facets`, `search_products`), and `diagnose_facet` no
  longer says that a category "has no bucket" when it has one. Categories that share a URL path are explained.
- `scan_listing_quality` can report products with the wrong visibility on Catalog Service. It takes one more
  request (at most 7).
- `explain_query_rules` finds synonym groups for a word inside a longer phrase.
- A category name that several categories with the same path share is accepted instead of refused as ambiguous.
- `structuredContent` has the resolved `category` when `category_path` was a name.
- `whoami` shows for every scope whether writes are allowed.
- `get_product` shows attributes with a value first, and tools without paging no longer suggest `nextCursor`.
