---
id: P4-03
title: Workers plan presets and per-call budgets
status: todo
depends: [P4-01]
adr: ADR-0009
---

# P4-03: Workers plan presets and per-call budgets

A tool's declared cost must fit the plan's subrequest and CPU limits.

## Acceptance

- [ ] Presets for Free and Paid plans: call budget, concurrency, timeouts
- [ ] Tools whose cost exceeds the preset are hidden, and `whoami` names them
- [ ] Composite tools (query checks, scans) capped to fit the Free plan
- [ ] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
