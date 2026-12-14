---
id: P2-07
title: Tool: diagnose_facet
status: done
depends: [P1-06]
adr: ADR-0008
---

# P2-07: Tool: diagnose_facet

Explain why a facet or filter value is missing or has surprising counts, the way `diagnose_product_visibility` explains a missing product.

## Acceptance

- [x] Checks: attribute metadata (filterable, sortable, numeric), facets returned for the phrase or category, and the SKU's own value when a SKU is given
- [x] Facet configuration is not readable with the storefront key: say so, and point to the admin group (phase 7) instead of guessing
- [x] Declared cost (6 in the worst case: category tree, metadata, facets, value probe, SKU read, SKU in results) asserted by tests; behaviour, hostile and router eval coverage
- [x] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
