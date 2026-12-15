---
id: P4-05
title: Cloudflare setup script
status: done
depends: [P4-02]
adr: ADR-0004
---

# P4-05: Cloudflare setup script

`pnpm cf:setup`: create D1, set secrets, deploy, print the connect snippet.

## Acceptance

- [x] Idempotent; works on Windows, macOS and Linux
- [x] Deploy-to-Cloudflare button in the README
- [x] Tests, docs and changeset (none: `cf:setup` is a repository script, not part of the npm package) as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
