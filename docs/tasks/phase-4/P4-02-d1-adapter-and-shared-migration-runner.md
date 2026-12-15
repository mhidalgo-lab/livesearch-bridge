---
id: P4-02
title: D1 adapter and shared migration runner
status: done
depends: [P4-01]
adr: ADR-0004
---

# P4-02: D1 adapter and shared migration runner

Storage on D1, passing the same contract suite as SQLite.

## Acceptance

- [x] Same migrations as SQLite through a shared runner (`migrate` from `packages/storage`, run on D1 by the Worker boot)
- [x] Batch sizes within Free-plan limits (a D1 batch counts as one query; no statement binds more than 100 parameters, and the driver refuses one that would)
- [x] Access resolved in one D1 round trip (`loadAccess` and `findTokenByPrefix` are one query each, tested)
- [x] Tests, docs and changeset (no changeset: private package) as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
