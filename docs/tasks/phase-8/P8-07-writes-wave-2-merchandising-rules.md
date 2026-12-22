---
id: P8-07
title: Writes wave 2: merchandising rules
status: done
depends: [P8-06]
adr: ADR-0021
---

# P8-07: Writes wave 2: merchandising rules

Create rules disabled or scheduled, update, enable and disable.

## Acceptance

- [x] Preview shows the live results the rule's conditions match today and which SKUs it would move
- [x] Delete only through disable first (search rules; a category rule has no disabled state, so it is one approval with a warning)
- [x] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
