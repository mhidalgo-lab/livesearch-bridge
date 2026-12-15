---
id: P4-09
title: CPU benchmark and cold start
status: done
depends: [P4-03]
adr: ADR-0009
---

# P4-09: CPU benchmark and cold start

Catch regressions in per-tool CPU and boot time against the Free plan's limits.

## Acceptance

- [x] Benchmark per tool against the fake; CI fails on a regression beyond a threshold
- [x] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk

Notes: `pnpm bench:cpu` (see `docs/dev/testing.md`). CPU is measured in Node, in process, against the fake; cold start and bundle size on the real bundle in Miniflare (workerd). The figures are checked on a staging Worker in P4-10.
