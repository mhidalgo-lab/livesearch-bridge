---
id: P7-10
title: Admin data in the diagnostic tools
status: done
depends: [P7-05, P7-06]
adr: ADR-0009
---

# P7-10: Admin data in the diagnostic tools

`diagnose_product_visibility` and `diagnose_facet` use admin data when the group is enabled: a hiding rule, a missing facet.

## Acceptance

- [x] Costs updated and asserted with and without the group
- [x] Without the group, output unchanged
- [x] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
