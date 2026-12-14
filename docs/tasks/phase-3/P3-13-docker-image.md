---
id: P3-13
title: Docker image
status: todo
depends: [P3-06]
adr: ADR-0003
---

# P3-13: Docker image

A small, signed image for self-hosting.

## Acceptance

- [ ] Non-root, read-only root filesystem, distroless or slim base, healthcheck
- [ ] SBOM and provenance; image signed; `latest` never moves backwards
- [ ] Published from the release workflow
- [ ] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
