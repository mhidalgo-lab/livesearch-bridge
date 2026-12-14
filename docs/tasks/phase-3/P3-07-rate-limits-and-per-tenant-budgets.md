---
id: P3-07
title: Rate limits and per-tenant budgets
status: todo
depends: [P3-06]
adr: ADR-0009
---

# P3-07: Rate limits and per-tenant budgets

Protect the upstream key and the server when several people share it.

## Acceptance

- [ ] Pluggable limiter interface: per token, per user, per credential (upstream requests)
- [ ] Per-workspace call budget and daily upstream request quota, reported in `whoami`
- [ ] 429 answers carry `Retry-After`
- [ ] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
