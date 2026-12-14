---
id: P2-07
title: Tool: diagnose_facet
status: todo
depends: [P1-06]
adr: ADR-0008
---

# P2-07: Tool: diagnose_facet

Explain why a facet or filter value is missing or has surprising counts, the way `diagnose_product_visibility` explains a missing product.

## Acceptance

- [ ] Checks: attribute metadata (filterable, sortable, numeric), facets returned for the phrase or category, and the SKU's own value when a SKU is given
- [ ] Facet configuration is not readable with the storefront key: say so, and point to the admin group (phase 7) instead of guessing
- [ ] Declared cost (expected 3-4) asserted by tests; behaviour, hostile and router eval coverage
- [ ] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
