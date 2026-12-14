---
id: P3-09
title: Admin REST API
status: todo
depends: [P3-04, P3-08]
adr: ADR-0004
---

# P3-09: Admin REST API

API-first management, used by the CLI now and the panel in phase 5.

## Acceptance

- [ ] Endpoints for credentials, scopes, workspaces, grants, users, tokens and audit queries
- [ ] Every change writes an audit row before it applies
- [ ] OpenAPI document generated and published with the docs
- [ ] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
