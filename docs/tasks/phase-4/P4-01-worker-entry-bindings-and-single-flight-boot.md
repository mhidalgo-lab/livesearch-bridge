---
id: P4-01
title: Worker entry, bindings and single-flight boot
status: todo
depends: [P3-16]
adr: ADR-0004
---

# P4-01: Worker entry, bindings and single-flight boot

`apps/worker`: the same HTTP app on Cloudflare Workers.

## Acceptance

- [ ] Bindings for D1, secrets and rate limiting; boot once per isolate with failure backoff
- [ ] No Node compatibility flag needed by core
- [ ] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
