---
id: P4-10
title: Cloudflare docs, review and release 0.4.0
status: done
depends: [P4-06, P4-07, P4-08, P4-09]
adr: ADR-0001
---

# P4-10: Cloudflare docs, review and release 0.4.0

Close the phase.

## Acceptance

- [x] Deploy, limits, costs and custom-domain guide
- [x] Staging verification and phase review
- [x] 0.4.0 released (2026-12-16: npm, GitHub Release, MCP Registry, GHCR image)
- [x] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk

Notes: staging results and the defects the real run found in `cf:setup` are in ADR-0016 ("Staging results"). The owner decided: optimise first, then cap. The MCP build was
trimmed (about 10 to 15 percent of CPU on the platform) and Free's call budget ceiling is 8. `cloudflare-jobs.md` is merged into the guide.
