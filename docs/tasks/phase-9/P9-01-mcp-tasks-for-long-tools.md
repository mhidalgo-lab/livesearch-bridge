---
id: P9-01
title: MCP Tasks for long tools
status: done
depends: [P2-18]
adr: ADR-0025
---

# P9-01: MCP Tasks for long tools

Run query checks, listing scans and comparisons as MCP tasks. Clients poll for the status: the SDK sends no task notifications (ADR-0025).

## Acceptance

- [x] Works on stdio, `serve` and the Worker
- [x] `LB_TASKS=off` switch; task records updated with compare-and-swap
- [x] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
