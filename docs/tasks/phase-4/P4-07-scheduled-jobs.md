---
id: P4-07
title: Scheduled jobs
status: todo
depends: [P4-02]
adr: ADR-0004
---

# P4-07: Scheduled jobs

Cron triggers for audit purge and master-key rotation on D1.

## Acceptance

- [ ] Bounded batches per run
- [ ] Job outcome in the audit log
- [ ] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
