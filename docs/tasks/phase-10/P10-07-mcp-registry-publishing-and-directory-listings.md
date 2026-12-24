---
id: P10-07
title: MCP Registry publishing and directory listings
status: done
depends: [P1-06]
adr: ADR-0002
---

# P10-07: MCP Registry publishing and directory listings

Publish to the MCP Registry from the release workflow with GitHub OIDC; confirm listings.

## Acceptance

- [x] Published from the release workflow with GitHub OIDC: 0.1.0 to 0.9.0 are listed and 0.9.0 is the latest (2026-12-24)
- [x] The entry matches `server.json`; its settings now come from `scripts/server-environment.ts` and include the opt-in
      groups added since 0.1 (listed with the next release)
- [x] Directories checked by reading them only, nothing submitted: `docs/guide/registry-listing.md`
- [x] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk

No changeset: `server.json` is not in the npm package.
