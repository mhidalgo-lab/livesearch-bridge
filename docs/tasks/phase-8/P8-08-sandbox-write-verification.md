---
id: P8-08
title: Sandbox write verification
status: done
depends: [P8-07]
adr: ADR-0021
---

# P8-08: Sandbox write verification

Every write tool verified on a writable sandbox, including undo.

## Acceptance

- [x] Synonym groups and a disabled search rule: create, update, delete and undo on a testing data space, lists equal to a saved copy afterwards (2026-12-22)
- [x] An enabled search rule through the tools (2026-12-23): enabled, updated, disabled, each undone where it applies; deleting it while enabled is refused
- [x] `set_category_rule` (create and replace) and `delete_category_rule` through the tools, with undo of the replacement and of the deletion (2026-12-23)
- [x] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
