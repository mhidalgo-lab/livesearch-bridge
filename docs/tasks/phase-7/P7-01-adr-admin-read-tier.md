---
id: P7-01
title: ADR: admin read tier
status: todo
depends: [P0-04]
adr: ADR-0006
---

# P7-01: ADR: admin read tier

Turn the admin spike into a decision: credential type and exchange, hosts, group registration, and what the admin tools may read.

## Acceptance

- [ ] Admin hosts added to the endpoint allowlist only when the group is enabled
- [ ] The admin credential is never usable by storefront tools and vice versa
- [ ] THREAT_MODEL.md: the admin credential as a new, higher-value asset
- [ ] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
