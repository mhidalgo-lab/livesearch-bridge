# ADR-0005: MCP SDK v2, stateless, both protocol eras

- Status: accepted
- Date: 2026-12-10

## Context

The MCP TypeScript SDK v2 splits client and server packages and supports the current and earlier protocol
revisions. Hosted modes will run behind load balancers and on Workers.

## Decision

- Use `@modelcontextprotocol/server` (exact pin) with zod 4 schemas as Standard Schema.
- The server holds no per-session state: every tool call builds its own frozen context. HTTP hosts will run the
  Streamable HTTP transport statelessly.
- Advertise tools with cached JSON Schemas and validate input in our own code (`advertisedSchema`, `parseInput`) so
  errors use our codes and never echo values.
- Support the clients' protocol versions the SDK supports; no features that require sessions (server-initiated
  sampling, subscriptions) in v1.

## Consequences

Validation is ours to maintain; the SDK's schema conversion is called once per schema.
