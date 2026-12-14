---
id: P3-06
title: HTTP app with per-workspace MCP endpoints
status: done
depends: [P3-04, P3-05]
adr: ADR-0005
---

# P3-06: HTTP app with per-workspace MCP endpoints

`packages/http-app` (Hono): `/mcp/{workspace}` serving the same core tools with a storage-backed `contextFor`.

## Acceptance

- [x] Stateless SDK v2 handler, both protocol eras
- [x] Health and readiness endpoints; request ids; access log on stderr
- [x] Origin and Host checks; body size cap; no CORS by default
- [x] `livesearch-bridge serve` command in `apps/cli`
- [x] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
