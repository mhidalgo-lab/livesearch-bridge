---
id: P7-01
title: ADR: admin read tier
status: done
depends: [P0-04]
adr: ADR-0006
---

# P7-01: ADR: admin read tier

Turn the admin spike into a decision: credential type and exchange, hosts, group registration, and what the admin tools may read.

## Acceptance

- [x] Admin hosts added to the endpoint allowlist only when the group is enabled
- [x] The admin credential is never usable by storefront tools and vice versa
- [x] THREAT_MODEL.md: the admin credential as a new, higher-value asset
- [x] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
