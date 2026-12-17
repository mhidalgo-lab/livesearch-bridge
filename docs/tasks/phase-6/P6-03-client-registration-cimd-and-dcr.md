---
id: P6-03
title: Client registration: CIMD and DCR
status: done
depends: [P6-01]
adr: ADR-0005
---

# P6-03: Client registration: CIMD and DCR

Support client ID metadata documents, and dynamic registration behind an owner switch.

## Acceptance

- [x] Metadata document policy (hosts, redirect URIs, size, fetch timeout)
- [x] Registration bounded for anonymous callers
- [x] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
