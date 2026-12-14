---
id: P7-02
title: Admin client and fake
status: todo
depends: [P7-01]
adr: ADR-0007
---

# P7-02: Admin client and fake

Token exchange, token cache per credential in `SharedServices`, typed documents for the admin API, and an admin side of the fake.

## Acceptance

- [ ] Token cached until shortly before expiry; never logged
- [ ] Schema snapshot and contract test for admin documents
- [ ] Registry refuses the `admin` group without an admin credential
- [ ] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
