---
id: P4-04
title: Rate limiting on Workers
status: todo
depends: [P4-01]
adr: ADR-0009
---

# P4-04: Rate limiting on Workers

The pluggable limiter from P3-07 on Workers.

## Acceptance

- [ ] Rate Limiting binding by default
- [ ] Optional exact limiter on a Durable Object for shared keys, measured on a staging Worker
- [ ] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
