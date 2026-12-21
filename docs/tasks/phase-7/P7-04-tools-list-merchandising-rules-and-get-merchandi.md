---
id: P7-04
title: Tools: list_merchandising_rules and get_merchandising_rule
status: done
depends: [P7-02]
adr: ADR-0008
---

# P7-04: Tools: list_merchandising_rules and get_merchandising_rule

Rules with their conditions (query, category), actions (boost, bury, pin, hide), schedule and status.

## Acceptance

- [x] Filters by status, condition text and SKU affected
- [x] Rule names and descriptions inside the envelope
- [x] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
