---
id: P8-02
title: Write framework
status: done
depends: [P8-01]
adr: ADR-0021
---

# P8-02: Write framework

`kind: 'write'` tools with dry run, preview and diff against current state.

## Acceptance

- [x] Audit row written before the mutation; refused if it cannot be written
- [x] Idempotency key per attempt: the change id. A change is claimed once and its mutation is sent once
- [x] Description lint for write tools; destructive hints set
- [x] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
