---
id: P4-03
title: Workers plan presets and per-call budgets
status: done
depends: [P4-01]
adr: ADR-0009
---

# P4-03: Workers plan presets and per-call budgets

A tool's declared cost must fit the plan's subrequest and CPU limits.

## Acceptance

- [x] Presets for Free and Paid plans: call budget, concurrency, timeouts, and the upstream requests per HTTP request (ADR-0016; sized by the D1 query limit, not only the subrequest limit)
- [x] Tools whose cost exceeds the preset are hidden, and `whoami` names them
- [x] Composite tools (query checks, scans) capped to fit the Free plan
- [x] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk

Notes: tools above the effective budget (or the per-request ceiling) are hidden on `serve`, stdio and Workers alike, and `whoami` names them (`hiddenByBudget`). Composite tools fit the Free preset by their declared cost (asserted for every tool). `Storage.recordToolCall` writes the audit row and counters in one batch; without a quota attempts are counted per call, with one they stay atomic per attempt.
