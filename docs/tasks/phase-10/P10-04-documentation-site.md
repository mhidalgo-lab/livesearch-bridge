---
id: P10-04
title: Documentation site
status: done
depends: [P2-18]
adr: ADR-0002
---

# P10-04: Documentation site

`site/` with guides, tool reference and ADRs; built and checked in CI.

## Acceptance

- [x] Built with Starlight from `docs/`; pull requests check every internal link, anchor and image and refuse
      third-party loads
- [x] The guides and references the structure needs, generated from source where practical, with a staleness test
- [x] Deployed to GitHub Pages from `main` only (`docs/dev/docs-site.md`)
- [x] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk

No changeset: the npm package does not change.
