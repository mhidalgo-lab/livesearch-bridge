---
id: P10-05
title: Versioning, support and deprecation policy
status: doing
depends: [P2-18]
adr: ADR-0027
---

# P10-05: Versioning, support and deprecation policy

What 1.0 promises: tool names, arguments, output shape, env names.

## Acceptance

- [x] Deprecated-config registry with startup warnings and doctor lines
- [x] The contract is recorded and compared in CI; released migrations are fixed by checksum
- [x] `docs/guide/versioning.md`, `docs/guide/upgrading.md`, SECURITY.md
- [ ] The owner accepts ADR-0027 and the periods in the policy
- [x] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk

Notes: the registry is empty. No new risk: the warnings show names only, and tests check that no value is printed.
Backporting a security fix to the previous minor needs a release branch, which the release workflow does not support
yet.
