---
id: P9-05
title: OS keychain for local credentials
status: done
depends: [P2-18]
adr: ADR-0024
---

# P9-05: OS keychain for local credentials

Revisit pending decision 5: let stdio read the key from the OS keychain.

## Acceptance

- [x] Fallback to the environment; `doctor` reports the source
- [x] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk

Verified on Linux only as far as a lookup of a missing entry; on Windows (from WSL) only the script's "no such entry"
path. Reading a stored entry is tested through an injected runner; macOS is untested.
