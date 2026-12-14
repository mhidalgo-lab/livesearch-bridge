---
id: P4-02
title: D1 adapter and shared migration runner
status: todo
depends: [P4-01]
adr: ADR-0004
---

# P4-02: D1 adapter and shared migration runner

Storage on D1, passing the same contract suite as SQLite.

## Acceptance

- [ ] Same migrations as SQLite through a shared runner
- [ ] Batch sizes within Free-plan limits
- [ ] Access resolved in one D1 round trip
- [ ] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
