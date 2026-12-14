---
id: P3-12
title: Pass-through workspaces
status: todo
depends: [P3-06]
adr: ADR-0006
---

# P3-12: Pass-through workspaces

Off by default: each request brings its own storefront key and scope headers, and nothing is stored.

## Acceptance

- [ ] Explicit opt-in per workspace; documented header names; key held only for the request
- [ ] Audited like stored-credential calls; cache keys include the fingerprint of the supplied key
- [ ] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
