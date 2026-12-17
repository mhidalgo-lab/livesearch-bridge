---
id: P6-02
title: Protected resource metadata per workspace
status: done
depends: [P6-01]
adr: ADR-0005
---

# P6-02: Protected resource metadata per workspace

Each workspace URL advertises its own resource and audience.

## Acceptance

- [x] Tokens refused on any other workspace
- [x] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
