---
id: P8-05
title: Snapshots and undo
status: todo
depends: [P8-02]
adr: ADR-0010
---

# P8-05: Snapshots and undo

Snapshot the synonyms or rule before a change and offer a restore.

## Acceptance

- [ ] Snapshots stored with the audit row; restore is itself an approved write
- [ ] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
