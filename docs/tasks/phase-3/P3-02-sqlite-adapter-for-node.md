---
id: P3-02
title: SQLite adapter for Node
status: done
depends: [P3-01]
adr: ADR-0004
---

# P3-02: SQLite adapter for Node

`packages/storage-sqlite`, the adapter `serve` uses.

## Acceptance

- [x] Passes the shared storage contract suite
- [x] WAL mode, busy timeout, file permissions 0600
- [x] Windows temp-dir cleanup handled in tests
- [x] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
