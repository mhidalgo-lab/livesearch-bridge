---
id: P4-08
title: Self-hosted to Worker migration
status: todo
depends: [P4-05]
adr: ADR-0004
---

# P4-08: Self-hosted to Worker migration

Move a `serve` database to a Worker without re-entering keys in plain text.

## Acceptance

- [ ] Encrypted export bundle; import re-seals under the Worker's master key
- [ ] Documented and tested round trip
- [ ] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
