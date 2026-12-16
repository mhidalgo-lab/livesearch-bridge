---
id: P5-09
title: Admin security review, docs and release 0.5.0
status: todo
depends: [P5-05, P5-06, P5-07, P5-08]
adr: ADR-0001
---

# P5-09: Admin security review, docs and release 0.5.0

Close the phase.

## Acceptance

- [x] Owner boundary checked on every writer
- [ ] Admin guide; phase review; 0.5.0 released (guide and review done; the release waits for the owner)
- [x] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk

Notes: two code reviews and two security reviews ran over the whole phase (panel, admin API authorization, storage and
query cost, identity and sessions); their findings were fixed before merge (ADR-0017 and ADR-0018 amendments, threat
model T44 to T47). The owner boundary is a generated test: every unsafe admin operation on a user's records, called by an
admin against the owner, is refused and changes nothing (`isolation-admin-matrix.ts`). The Worker bundle grew from 330 to
422 KiB gzip with the panel and `jose` (Free allows 3 MiB); the baseline was updated, CPU and cold start are unchanged.
