---
id: P3-03
title: Secrets encryption and master-key rotation
status: todo
depends: [P3-01]
adr: ADR-0004
---

# P3-03: Secrets encryption and master-key rotation

Storefront keys (and later admin credentials) are sealed at rest.

## Acceptance

- [ ] AES-GCM with per-record nonce and associated data binding the record id and kind
- [ ] Master key from `LB_MASTER_KEY` (or file); several keys accepted during rotation; `rotate-keys` command re-seals in batches
- [ ] Keys and plaintext never logged; `Secret.hint()` in every message
- [ ] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
