---
id: P5-01
title: Identity providers and owner bootstrap
status: done
depends: [P3-16]
adr: ADR-0004
---

# P5-01: Identity providers and owner bootstrap

Sign-in for the admin panel: Google, GitHub, Cloudflare Access and generic OIDC.

## Acceptance

- [x] First owner bound with a one-time setup code that never travels in a URL
- [x] Allowlist by email or domain; auto-provisioning off by default
- [x] Provider tokens not kept after the identity lookup
- [x] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
