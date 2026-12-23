---
id: P9-03
title: Search quality monitors
status: done
depends: [P2-05, P3-16]
adr: ADR-0022
---

# P9-03: Search quality monitors

Saved query checks that run on a schedule on `serve` and the Worker, keep their history and flag regressions.

## Acceptance

- [x] A monitor is a saved `check_search_queries` input bound to a workspace and scope
- [x] Runs on a schedule within the workspace's quota; results stored
- [x] Regression rules (expected SKU dropped, zero results, count change) and an optional webhook
- [x] ADR for the webhook: hard rule 7 allows outbound requests only to the fixed Live Search hosts, so an operator-configured destination (https only, no private addresses, no redirects, payload without upstream text outside the envelope) needs its own decision
- [x] Read tools to list monitors and their history
- [x] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
