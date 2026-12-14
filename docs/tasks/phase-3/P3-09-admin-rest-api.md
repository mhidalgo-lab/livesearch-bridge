---
id: P3-09
title: Admin REST API
status: done
depends: [P3-04, P3-08]
adr: ADR-0004
---

# P3-09: Admin REST API

API-first management, used by the CLI now and the panel in phase 5.

## Acceptance

- [x] Endpoints for credentials, scopes, workspaces, grants, users, tokens and audit queries
- [x] Every change writes an audit row before it applies
- [x] OpenAPI document generated and published with the docs
- [x] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
