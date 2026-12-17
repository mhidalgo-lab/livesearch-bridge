---
id: P6-05
title: Token lifecycle
status: done
depends: [P6-04]
adr: ADR-0005
---

# P6-05: Token lifecycle

Expiry, refresh-token rotation with reuse detection, revocation, and concurrent refreshes from real clients.

## Acceptance

- [x] Idle expiry and last-used time
- [x] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
