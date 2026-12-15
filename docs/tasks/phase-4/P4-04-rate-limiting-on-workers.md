---
id: P4-04
title: Rate limiting on Workers
status: done
depends: [P4-01]
adr: ADR-0009
---

# P4-04: Rate limiting on Workers

The pluggable limiter from P3-07 on Workers.

## Acceptance

- [x] Rate Limiting binding by default
- [x] Optional exact limiter on a Durable Object for shared keys
- [x] Measured on a staging Worker: `scripts/worker-limiter-latency.ts` is written and documented (`docs/dev/testing.md`); P4-10 runs it on staging for both modes and records the numbers in ADR-0016
- [x] Tests, docs and changeset (no changeset: the Worker is private and the npm package is unchanged) as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk

Staging (P4-10): the Durable Object limiter adds about 155 ms at the median over the binding from one client location and 0.1 ms of CPU; numbers in ADR-0016.
