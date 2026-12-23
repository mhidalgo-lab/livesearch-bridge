---
id: P9-09
title: Upstream schema drift watch
status: done
depends: [P0-03]
adr: ADR-0007
---

# P9-09: Upstream schema drift watch

A weekly job compares the live schema with the committed snapshot and reports changes that affect our documents.

## Acceptance

- [x] Runs only where a sandbox key is configured
- [x] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk

Open: the first run against a sandbox (`pnpm schema:drift`, see `docs/dev/testing.md`). No changeset: the npm package
does not change.

Live run 2026-12-23 (Catalog Service, search and admin schemas): nothing breaking and nothing to review; one new field we do not read
(`ProductViewAttribute.dataType`).
