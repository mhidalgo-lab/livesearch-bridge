---
id: P2-04
title: Resolve a configurable selection in get_product_variants
status: todo
depends: [P1-06]
adr: ADR-0007
---

# P2-04: Resolve a configurable selection in get_product_variants

Add an optional `selected_options` argument backed by `refineProduct`: given a parent SKU and chosen option ids, return the child product or the options still to choose.

## Acceptance

- [ ] New typed document for `refineProduct`; schema contract test updated
- [ ] Output says which options remain and whether the selection resolves to a sellable child (price, stock)
- [ ] Optional argument only; no change for existing calls. Changeset added
- [ ] Fake, behaviour and hostile tests
- [ ] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
