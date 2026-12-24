---
id: P6-08
title: Client compatibility matrix
status: doing
depends: [P6-05]
adr: ADR-0005
---

# P6-08: Client compatibility matrix

Record which clients connect, with which auth, on Node and on the Worker.

## Acceptance

- [ ] claude.ai web, Claude mobile, Claude Desktop, Claude Code, IDE clients
- [x] Results in `docs/guide/`
- [x] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk

Notes: the matrix is in `docs/reference/client-compatibility.md`. Verified in CI: the official MCP TypeScript SDK client (CIMD and DCR, on
`serve` in process: `packages/http-app/test/oauth-sdk-client.test.ts`), a raw spec-following client on `serve` and on the
Worker (`oauth*.test.ts`, `apps/worker/test/oauth.e2e.test.ts`), device tokens everywhere. claude.ai web, Claude mobile,
Claude Desktop, Claude Code and IDE clients still need a run against a reachable `https:` deployment; that row-by-row
check is the open acceptance item, and it includes connecting from the phone and the web (moved here from P6-09 when
0.6.0 was released).
