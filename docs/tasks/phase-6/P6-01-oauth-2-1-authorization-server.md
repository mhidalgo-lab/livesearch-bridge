---
id: P6-01
title: OAuth 2.1 authorization server
status: done
depends: [P5-09]
adr: ADR-0005
---

# P6-01: OAuth 2.1 authorization server

Let clients that cannot hold a static token (claude.ai web, Claude mobile) connect.

## Acceptance

- [x] Authorization code with PKCE only; short-lived access tokens bound to one workspace
- [x] Sign-in through the identity providers of P5-01
- [x] ADR for the authorization server design
- [x] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
