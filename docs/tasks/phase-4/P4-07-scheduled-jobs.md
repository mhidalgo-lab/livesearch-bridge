---
id: P4-07
title: Scheduled jobs
status: done
depends: [P4-02]
adr: ADR-0004
---

# P4-07: Scheduled jobs

Cron triggers for audit purge and master-key rotation on D1.

## Acceptance

- [x] Bounded batches per run (10 x 1000 audit rows, 100 re-seals)
- [x] Job outcome in the audit log (`job.audit-purge`, `job.rotate-keys`; no row for a run that did nothing)
- [x] Tests, docs and changeset (no changeset: the Worker is private; the shared helpers are internal) as `docs/dev/` requires; THREAT_MODEL.md updated (T33)
