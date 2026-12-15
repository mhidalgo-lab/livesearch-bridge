---
id: P3-13
title: Docker image
status: done
depends: [P3-06]
adr: ADR-0003
---

# P3-13: Docker image

A small, signed image for self-hosting.

## Acceptance

- [x] Non-root, read-only root filesystem, distroless base (`docker/Dockerfile`), `healthcheck` subcommand as the image HEALTHCHECK
- [x] Smoke test in CI: start `serve` read-only and wait for the container to be healthy (`ci.yml`, `docker` job; first real run on the pull request)
- [x] SBOM and provenance; image signed (cosign keyless); `latest` never moves backwards (`scripts/docker-tags.ts`)
- [x] Published from the release workflow (`image` job; first published with 0.3.0, network egress blocked to an allowlist)
- [x] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
