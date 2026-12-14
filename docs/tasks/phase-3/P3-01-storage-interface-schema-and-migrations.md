---
id: P3-01
title: Storage interface, schema and migrations
status: done
depends: [P2-18]
adr: ADR-0004
---

# P3-01: Storage interface, schema and migrations

`packages/storage`: the web-runtime storage contract used by `serve` and the Worker.

## Acceptance

- [x] Tables: users, identities, credentials (sealed), scopes, workspaces, grants, device tokens, audit, settings, schema version
- [x] Forward-only migrations with a version table and a test that upgrades every previous schema
- [x] No Node APIs (runtime-imports check covers the package)
- [x] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
