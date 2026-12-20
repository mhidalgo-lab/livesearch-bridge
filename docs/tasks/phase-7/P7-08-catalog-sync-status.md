---
id: P7-08
title: Catalog sync status
status: todo
depends: [P7-02]
adr: ADR-0008
---

# P7-08: Catalog sync status

Whether catalog changes have reached the services, where the platform exposes sync status (to-verify). The admin
spike found no sync, feed or index field on the admin GraphQL (P0-04), so this needs another source.

## Acceptance

- [ ] If nothing is exposed: record that in RESEARCH.md and drop the tool
- [ ] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
