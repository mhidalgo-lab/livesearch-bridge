# ADR-0004: Runtime-agnostic core, Hono for HTTP hosts

- Status: accepted
- Date: 2026-12-10

## Context

The same tools must run under stdio on Node, a Node server and a Cloudflare Worker.

## Decision

- `packages/core` uses only web-standard APIs (fetch, WebCrypto, TextEncoder, URL). No `node:*`, `process`,
  `Buffer` or `require`; `scripts/check-runtime-imports.ts` enforces it for packages marked
  `"livesearchBridge": { "runtime": "web" }`.
- Host specifics (env, files, stdio, HTTP server, storage) live in `apps/*` and future host packages, and reach core
  only through `ToolContext` and `SharedServices`.
- HTTP hosts (phase 2–3) use Hono, which runs on both Node and Workers.

## Consequences

Some conveniences (Buffer, fs) are unavailable in core; tests run core in Node but the lint keeps it portable.
