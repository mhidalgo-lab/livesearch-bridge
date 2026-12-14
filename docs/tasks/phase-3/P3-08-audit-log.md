---
id: P3-08
title: Audit log
status: doing
depends: [P3-06]
adr: ADR-0008
---

# P3-08: Audit log

Who ran which tool, on which scope, at what cost and with what outcome.

## Acceptance

- [x] Rows: time, user, device, workspace, scope, tool, upstream requests used, duration, outcome code
- [x] Argument values are not stored (they can hold catalog text); argument names only
- [ ] Retention setting and purge command (setting `LB_AUDIT_RETENTION_DAYS` and the automatic purge at startup and every 6 hours are done in P3-06; the `audit purge` CLI command is P3-10)
- [x] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
