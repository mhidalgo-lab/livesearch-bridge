---
id: P3-11
title: Credential validation
status: todo
depends: [P3-03]
adr: ADR-0006
---

# P3-11: Credential validation

A storefront key is checked when saved, and its last status is visible.

## Acceptance

- [ ] Probe on save and on demand; status and time stored; failures explained (wrong endpoint, wrong environment id, revoked key)
- [ ] Validation results never echo the key
- [ ] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
