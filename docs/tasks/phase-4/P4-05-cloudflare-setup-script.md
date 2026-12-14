---
id: P4-05
title: Cloudflare setup script
status: todo
depends: [P4-02]
adr: ADR-0004
---

# P4-05: Cloudflare setup script

`pnpm cf:setup`: create D1, set secrets, deploy, print the connect snippet.

## Acceptance

- [ ] Idempotent; works on Windows, macOS and Linux
- [ ] Deploy-to-Cloudflare button in the README
- [ ] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
