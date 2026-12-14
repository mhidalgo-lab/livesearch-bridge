---
id: P9-01
title: MCP Tasks for long tools
status: todo
depends: [P2-18]
adr: ADR-0005
---

# P9-01: MCP Tasks for long tools

Run query checks, listing scans and comparisons as MCP tasks with status notifications.

## Acceptance

- [ ] Works on stdio, `serve` and the Worker
- [ ] `LB_TASKS=off` switch; task records updated with compare-and-swap
- [ ] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
