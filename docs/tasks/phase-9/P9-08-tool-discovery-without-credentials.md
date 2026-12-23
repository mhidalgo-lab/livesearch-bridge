---
id: P9-08
title: Tool discovery without credentials
status: done
depends: [P2-18]
adr: ADR-0024
---

# P9-08: Tool discovery without credentials

`tools/list` works before a key is set, so registries and clients can inspect the server.

## Acceptance

- [x] Calls without a key fail with a setup hint
- [x] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
