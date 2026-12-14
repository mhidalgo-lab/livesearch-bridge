---
'livesearch-bridge': minor
---

Optional storefront links. Set `LB_STOREFRONT_URL` (or `storefrontUrl` per scope in the YAML file) and
`search_products`, `get_product` and `diagnose_product_visibility` return links to the product page, the search results
page and the category page in `structuredContent`, and the search and category page links in their notes. Path
patterns are configurable (`LB_STOREFRONT_PRODUCT_PATH`, `LB_STOREFRONT_SEARCH_PATH`, `LB_STOREFRONT_CATEGORY_PATH`).
Links are built from the configured URL with encoded values, an upstream URL is used only on the same origin, and
nothing is fetched. `whoami` shows the settings.
