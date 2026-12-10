# ADR-0002: Naming and disclaimer

- Status: accepted
- Date: 2026-12-10

## Context

The project connects AI assistants to a commercial product it is not affiliated with. Names must be descriptive
without implying endorsement, and consistent across npm, the MCP Registry, the plugin and environment variables.

## Decision

- npm package and binary: `livesearch-bridge`. MCP Registry: `io.github.mhidalgo-lab/livesearch-bridge`. Repository:
  `mhidalgo-lab/livesearch-bridge`. MCP server key in client configs: `livesearch`.
- Environment variables use the prefix `LB_`; internal identifiers `lb_`/`Lb`; error codes `LB_*`.
- Every surface (README, package README, CLI help, server instructions, plugin description, NOTICE) states that the
  project is unofficial and not affiliated with Adobe. No Adobe logos.

## Consequences

`LB_` is short and unclaimed by the platform's own variables. The disclaimer is checked by `check-package`.
