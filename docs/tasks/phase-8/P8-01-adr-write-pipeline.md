---
id: P8-01
title: ADR: write pipeline
status: todo
depends: [P7-11]
adr: ADR-0010
---

# P8-01: ADR: write pipeline

The design ADR-0010 asks for before any write code: enablement, preview, diff, approval, audit and undo.

## Acceptance

- [ ] Writes need the `writes` group, an admin-write credential, an owner switch per workspace and `LB_WRITES=on` for stdio
- [ ] Approval required by default; what counts as approval for each host
- [ ] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
