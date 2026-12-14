---
id: P3-04
title: Access model: workspaces and grants
status: todo
depends: [P3-01]
adr: ADR-0011
---

# P3-04: Access model: workspaces and grants

A workspace is a named set of scopes and tool groups; a grant gives a user a subset of it. Effective access is the intersection.

## Acceptance

- [ ] ADR for the access model (roles: owner, admin, member)
- [ ] Resolver returns the scopes, tools and budget for one user and workspace in one storage round trip
- [ ] Unit tests for every combination of workspace and grant narrowing
- [ ] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
