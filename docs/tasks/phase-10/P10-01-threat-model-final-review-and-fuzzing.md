---
id: P10-01
title: Threat model final review and fuzzing
status: done
depends: [P8-09]
adr: ADR-0008
---

# P10-01: Threat model final review and fuzzing

Review every entry point; fuzz config parsing, cursors, filters and the envelope.

## Acceptance

- [x] Every parser of outside input has a property-based test with a fixed seed (`docs/dev/testing.md`, "Fuzzing")
- [x] Bugs found are fixed, each with an ordinary regression test
- [x] Every entry point is listed in THREAT_MODEL.md with its threats; the inventories in `docs/security/` match the code
- [x] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
