---
id: P7-08
title: Catalog sync status
status: done
depends: [P7-02]
adr: ADR-0008
---

# P7-08: Catalog sync status

Whether catalog changes have reached the services, where the platform exposes sync status (to-verify). The admin
spike found no sync, feed or index field on the admin GraphQL (P0-04), so this needs another source.

## Acceptance

- [x] If nothing is exposed: record that in RESEARCH.md and drop the tool
- [x] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk

Result (2026-12-21): the admin GraphQL exposes no catalog sync, feed or index status (P0-04, recorded in `docs/RESEARCH.md` "Admin API"). The tool is dropped; the guide tells people to check sync in the Commerce admin. There is no `dropped` status in ADR-0001, so the task is `done`: its acceptance was to decide, and it did.
