---
id: P8-01
title: ADR: write pipeline
status: done
depends: [P7-11]
adr: ADR-0021
---

# P8-01: ADR: write pipeline

The design ADR-0010 asks for before any write code: enablement, preview, diff, approval, audit and undo.

## Acceptance

- [x] Writes need the `writes` group, an admin-write credential, an owner switch per workspace and `LB_WRITES=on` for stdio
- [x] Approval required by default; what counts as approval for each host
- [x] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
