---
id: P5-02
title: Admin sessions, roles, CSRF and re-authentication
status: todo
depends: [P5-01]
adr: ADR-0004
---

# P5-02: Admin sessions, roles, CSRF and re-authentication

Sessions for people, separate from device tokens.

## Acceptance

- [ ] Owner, admin and member roles; only owners create, demote or disable administrators; at least one owner always remains
- [ ] CSRF protection on every form; re-authentication for sensitive actions; cap on live sessions per user
- [ ] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
