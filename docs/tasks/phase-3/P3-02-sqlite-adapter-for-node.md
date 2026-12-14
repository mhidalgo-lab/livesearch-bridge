---
id: P3-02
title: SQLite adapter for Node
status: todo
depends: [P3-01]
adr: ADR-0004
---

# P3-02: SQLite adapter for Node

`packages/storage-sqlite`, the adapter `serve` uses.

## Acceptance

- [ ] Passes the shared storage contract suite
- [ ] WAL mode, busy timeout, file permissions 0600
- [ ] Windows temp-dir cleanup handled in tests
- [ ] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
