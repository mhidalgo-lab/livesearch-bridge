---
id: P4-09
title: CPU benchmark and cold start
status: todo
depends: [P4-03]
adr: ADR-0009
---

# P4-09: CPU benchmark and cold start

Catch regressions in per-tool CPU and boot time against the Free plan's limits.

## Acceptance

- [ ] Benchmark per tool against the fake; CI fails on a regression beyond a threshold
- [ ] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
