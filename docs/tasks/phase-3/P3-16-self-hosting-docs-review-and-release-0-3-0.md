---
id: P3-16
title: Self-hosting docs, review and release 0.3.0
status: doing
depends: [P3-13, P3-14, P3-15]
adr: ADR-0001
---

# P3-16: Self-hosting docs, review and release 0.3.0

Close the phase.

## Acceptance

- [x] Self-hosting guide (Docker, systemd, reverse proxy, backups, key rotation) with commands checked in CI (`docs/guide/self-hosting.md`, `pnpm check:self-hosting`, `ci.yml`)
- [ ] Phase review and live verification; LESSONS-LEARNED.md updated (done: L-040 to L-048); 0.3.0 released (done: npm, GitHub Release, MCP Registry, signed image on GHCR; open: live verification of `serve` against a sandbox, by someone with access)
- [x] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
