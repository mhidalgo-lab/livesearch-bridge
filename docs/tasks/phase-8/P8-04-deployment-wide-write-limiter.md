---
id: P8-04
title: Deployment-wide write limiter
status: todo
depends: [P8-02]
adr: ADR-0009
---

# P8-04: Deployment-wide write limiter

Writes are rate limited across the whole deployment, not per isolate.

## Acceptance

- [ ] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
