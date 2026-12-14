---
id: P3-08
title: Audit log
status: todo
depends: [P3-06]
adr: ADR-0008
---

# P3-08: Audit log

Who ran which tool, on which scope, at what cost and with what outcome.

## Acceptance

- [ ] Rows: time, user, device, workspace, scope, tool, upstream requests used, duration, outcome code
- [ ] Argument values are not stored (they can hold catalog text); argument names only
- [ ] Retention setting and purge command (purge command done: `admin audit purge`, P3-10)
- [ ] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
