---
id: P6-09
title: OAuth docs, review and release 0.6.0
status: done
depends: [P6-06, P6-07, P6-08]
adr: ADR-0001
---

# P6-09: OAuth docs, review and release 0.6.0

Close the phase.

## Acceptance

- [x] Phase review; 0.6.0 released
- [ ] Connecting from the phone and the web: moved to P6-08, the real-client check
- [x] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk

Notes:

- Reviews run before merge, over the whole phase:
  - one code review and one security audit;
  - a verification review of their fixes.

  Every finding was fixed in PR #24. The owner decided two of them: dynamically registered clients need an owner's
  approval, and `serve` resolves metadata-document hosts and refuses private addresses.
- ADR-0019 records the amendments. THREAT_MODEL gains T48 to T55.
- 0.6.0 was released on 2026-12-17. It is on npm with provenance, in a GitHub Release, in the MCP Registry and as a GHCR
  image.
- Connecting real clients from the phone and the web is tracked in P6-08. It needs a reachable `https:` deployment.
