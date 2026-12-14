---
id: P3-14
title: Authorization and isolation tests
status: done
depends: [P3-07, P3-08, P3-12]
adr: ADR-0011
---

# P3-14: Authorization and isolation tests

Prove that one user cannot reach another workspace's scopes, cache entries, audit rows or credentials.

Tests: `packages/http-app/test/isolation.test.ts` (MCP: users x workspaces x grant shapes, scope arguments per tool, audit
attribution, cache keys, pass-through), `isolation-admin.test.ts` (every admin route from the route table against every
role and invalid token), world and seeding in `isolation-world.ts`.

## Acceptance

- [x] Matrix of users, workspaces and grants over every endpoint and tool
- [x] Cache isolation across scopes and credentials
- [x] Pass-through requests cannot read stored credentials
- [x] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
