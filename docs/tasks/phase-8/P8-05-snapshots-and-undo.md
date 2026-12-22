---
id: P8-05
title: Snapshots and undo
status: done
depends: [P8-02]
adr: ADR-0021
---

# P8-05: Snapshots and undo

Snapshot the synonyms or rule before a change and offer a restore.

## Acceptance

- [x] Snapshots stored with the change the audit row names (the audit log holds no values); restore is itself an approved write
- [x] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
