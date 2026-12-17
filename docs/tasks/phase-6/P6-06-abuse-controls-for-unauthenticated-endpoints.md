---
id: P6-06
title: Abuse controls for unauthenticated endpoints
status: done
depends: [P6-03]
adr: ADR-0009
---

# P6-06: Abuse controls for unauthenticated endpoints

Registration, metadata fetch and the consent post are reachable without a token: bound them.

## Acceptance

- [x] Edge rate limits on Workers; operator view of refusals
- [x] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
