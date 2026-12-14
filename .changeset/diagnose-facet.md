---
'livesearch-bridge': minor
---

New `diagnose_facet` tool (diagnostics group): explains why a facet or a facet value is missing, empty or counted
oddly for a phrase or category. It checks attribute metadata (filterable, sortable, numeric, with "did you mean" for
close codes), whether the facet comes back and how many buckets it has, whether the value is among them, the count
when filtering on the value against the bucket count, and the value a SKU carries and whether it is in the result
set. Facet configuration is not readable with the storefront key; the tool says so. Takes `attribute`, `value`,
`phrase`, `category_path`, `sku`, `scope` and `customer_group`; declared cost 6.
