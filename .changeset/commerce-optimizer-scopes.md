---
'livesearch-bridge': minor
---

A scope can now target a public Adobe Commerce Optimizer catalog view: `LB_API=optimizer` with
`LB_OPTIMIZER_TENANT_ID`, `LB_OPTIMIZER_VIEW_ID` and optional `LB_OPTIMIZER_REGION`, `LB_OPTIMIZER_PRICE_BOOK_ID` and
`LB_OPTIMIZER_POLICIES` (YAML: `api: optimizer`, `tenantId`, `viewId`, `region`, `priceBookId`, `policies`). No key is
sent and private views are refused. `search_products`, `get_facets`, `get_product`, `get_product_variants`,
`list_search_attributes` and `whoami` work on such a scope; tools that need a customer group, the category tree or
Catalog Service-only queries answer `LB_INPUT_INVALID` ("not available for this API kind"). `doctor` and `whoami` show
the kind and the view. Built from public documentation without a sandbox check.
