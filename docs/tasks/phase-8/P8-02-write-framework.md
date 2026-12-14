---
id: P8-02
title: Write framework
status: todo
depends: [P8-01]
adr: ADR-0010
---

# P8-02: Write framework

`kind: 'write'` tools with dry run, preview and diff against current state.

## Acceptance

- [ ] Audit row written before the mutation; refused if it cannot be written
- [ ] Idempotency key per attempt
- [ ] Description lint for write tools; destructive hints set
- [ ] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
