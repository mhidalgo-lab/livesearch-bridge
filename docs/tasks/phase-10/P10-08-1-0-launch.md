---
id: P10-08
title: 1.0 launch
status: todo
depends: [P6-08, P10-02, P10-04, P10-05]
adr: ADR-0001
---

# P10-08: 1.0 launch

Release 1.0.0 and announce it.

## Acceptance

- [ ] The outside review (P10-02) and the real-client checks (P6-08) are done (owner decision, 2026-12-24)
- [x] The release workflow can publish a fix from a release branch: the policy promises security fixes for the previous
      minor for 3 months (`docs/dev/releasing.md`, *A patch of an older minor*). Not tried with a real release yet
- [ ] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
