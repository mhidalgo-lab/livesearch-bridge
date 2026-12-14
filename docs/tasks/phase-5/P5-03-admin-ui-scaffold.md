---
id: P5-03
title: Admin UI scaffold
status: todo
depends: [P5-02]
adr: ADR-0004
---

# P5-03: Admin UI scaffold

`packages/admin-ui` with server-rendered Hono JSX and a strict CSP; works on a phone.

## Acceptance

- [ ] No inline scripts; nonce-based CSP; no third-party assets
- [ ] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
