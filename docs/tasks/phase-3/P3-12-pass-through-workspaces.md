---
id: P3-12
title: Pass-through workspaces
status: done
depends: [P3-06]
adr: ADR-0006
---

# P3-12: Pass-through workspaces

Off by default: each request brings its own storefront key and scope headers, and nothing is stored.

## Acceptance

- [x] Explicit opt-in per workspace; documented header names; key held only for the request
- [x] Audited like stored-credential calls; cache keys include the fingerprint of the supplied key
- [x] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
