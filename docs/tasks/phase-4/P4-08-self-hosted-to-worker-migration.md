---
id: P4-08
title: Self-hosted to Worker migration
status: done
depends: [P4-05]
adr: ADR-0004
---

# P4-08: Self-hosted to Worker migration

Move a `serve` database to a Worker without re-entering keys in plain text.

## Acceptance

- [x] Encrypted export bundle; import re-seals under the Worker's master key
- [x] Documented and tested round trip
- [x] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
