---
id: P5-04
title: Admin screens
status: done
depends: [P5-03]
adr: ADR-0011
---

# P5-04: Admin screens

Manage credentials, scopes, workspaces, grants, tokens and users in the browser.

## Acceptance

- [x] A "test scope" button runs the `whoami` probe and shows the result
- [x] Scope form helps with store, store view and customer group codes
- [x] Lists paged by keyset; cost does not grow with the number of users
- [x] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
