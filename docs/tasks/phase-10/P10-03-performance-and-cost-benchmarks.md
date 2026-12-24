---
id: P10-03
title: Performance and cost benchmarks
status: done
depends: [P4-09]
adr: ADR-0009
---

# P10-03: Performance and cost benchmarks

Published numbers for stdio, `serve` and the Worker.

## Acceptance

- [x] Repeatable measurement of stdio, `serve` and the Worker (`pnpm bench:hosts`), published in
      `docs/guide/benchmarks.md` with the machine, its load and the limits of the method
- [x] Upstream requests per tool come from the declared `cost`; a test fails when the page drifts
- [x] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk

Notes: no changeset (nothing in the npm package changes) and no new risk for THREAT_MODEL.md (a local script, loopback
only). The figures on the platform itself are those of P4-10; they were not measured again.
