---
id: P9-05
title: OS keychain for local credentials
status: todo
depends: [P2-18]
adr: ADR-0006
---

# P9-05: OS keychain for local credentials

Revisit pending decision 5: let stdio read the key from the OS keychain.

## Acceptance

- [ ] Fallback to the environment; `doctor` reports the source
- [ ] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
