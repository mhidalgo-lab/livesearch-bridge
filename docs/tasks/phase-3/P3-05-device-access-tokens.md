---
id: P3-05
title: Device access tokens
status: todo
depends: [P3-04]
adr: ADR-0004
---

# P3-05: Device access tokens

Bearer tokens for laptops before OAuth exists: one per device, revocable.

## Acceptance

- [ ] Token shown once; stored as a hash with a short public prefix
- [ ] Expiry, last-used time, per-user cap, revoke and revoke-all
- [ ] Constant-time comparison; failed attempts throttled without locking out valid tokens
- [ ] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
