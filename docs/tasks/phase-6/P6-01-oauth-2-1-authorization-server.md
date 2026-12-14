---
id: P6-01
title: OAuth 2.1 authorization server
status: todo
depends: [P5-09]
adr: ADR-0005
---

# P6-01: OAuth 2.1 authorization server

Let clients that cannot hold a static token (claude.ai web, Claude mobile) connect.

## Acceptance

- [ ] Authorization code with PKCE only; short-lived access tokens bound to one workspace
- [ ] Sign-in through the identity providers of P5-01
- [ ] ADR for the authorization server design
- [ ] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
