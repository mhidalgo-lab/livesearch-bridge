---
id: P9-09
title: Upstream schema drift watch
status: todo
depends: [P0-03]
adr: ADR-0007
---

# P9-09: Upstream schema drift watch

A weekly job compares the live schema with the committed snapshot and reports changes that affect our documents.

## Acceptance

- [ ] Runs only where a sandbox key is configured
- [ ] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
