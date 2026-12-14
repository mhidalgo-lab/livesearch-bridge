---
'livesearch-bridge': minor
---

New `list_categories` tool: the category tree a customer group can browse, with paths, levels and child counts,
filtered by parent, depth or text and paged over one capped request. Every `category_path` argument now also takes a
category name or a partial path, resolved through the cached tree; several matches give `LB_AMBIGUOUS` with the
candidates. A response cache (on by default, `LB_CACHE=off` to disable) reuses attribute metadata and the category
tree for 10 minutes and identical searches for 30 seconds, per credential, scope and customer group; `_meta` reports
cache hits and their age. Declared costs of `search_products`, `get_facets`, `compare_search_scopes` and
`diagnose_product_visibility` rise by one for the category tree.
