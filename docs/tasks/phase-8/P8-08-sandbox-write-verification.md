---
id: P8-08
title: Sandbox write verification
status: doing
depends: [P8-07]
adr: ADR-0021
---

# P8-08: Sandbox write verification

Every write tool verified on a writable sandbox, including undo.

## Acceptance

- [x] Synonym groups and a disabled search rule: create, update, delete and undo on a testing data space, lists equal to a saved copy afterwards (2026-12-22)
- [ ] An enabled search rule changed through the tools
- [ ] `set_category_rule` and `delete_category_rule` through the tools (their mutations are verified by the write spike)
- [ ] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
