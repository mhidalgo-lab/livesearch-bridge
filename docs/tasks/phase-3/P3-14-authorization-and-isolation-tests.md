---
id: P3-14
title: Authorization and isolation tests
status: todo
depends: [P3-07, P3-08, P3-12]
adr: ADR-0011
---

# P3-14: Authorization and isolation tests

Prove that one user cannot reach another workspace's scopes, cache entries, audit rows or credentials.

## Acceptance

- [ ] Matrix of users, workspaces and grants over every endpoint and tool
- [ ] Cache isolation across scopes and credentials
- [ ] Pass-through requests cannot read stored credentials
- [ ] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
