---
id: P3-07
title: Rate limits and per-tenant budgets
status: done
depends: [P3-06]
adr: ADR-0009
---

# P3-07: Rate limits and per-tenant budgets

Protect the upstream key and the server when several people share it.

## Acceptance

- [x] Pluggable limiter interface: per token, per user, per credential (upstream requests)
- [x] Per-workspace call budget and daily upstream request quota, reported in `whoami`
- [x] 429 answers carry `Retry-After`
- [x] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
