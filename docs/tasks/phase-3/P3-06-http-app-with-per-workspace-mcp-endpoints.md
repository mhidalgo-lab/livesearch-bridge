---
id: P3-06
title: HTTP app with per-workspace MCP endpoints
status: todo
depends: [P3-04, P3-05]
adr: ADR-0005
---

# P3-06: HTTP app with per-workspace MCP endpoints

`packages/http-app` (Hono): `/mcp/{workspace}` serving the same core tools with a storage-backed `contextFor`.

## Acceptance

- [ ] Stateless SDK v2 handler, both protocol eras
- [ ] Health and readiness endpoints; request ids; access log on stderr
- [ ] Origin and Host checks; body size cap; no CORS by default
- [ ] `livesearch-bridge serve` command in `apps/cli`
- [ ] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
