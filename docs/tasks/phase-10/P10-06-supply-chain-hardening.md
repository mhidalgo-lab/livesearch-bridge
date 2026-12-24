---
id: P10-06
title: Supply-chain hardening
status: doing
depends: [P1-06]
adr: ADR-0003
---

# P10-06: Supply-chain hardening

Provenance attached to GitHub Releases, OpenSSF Best Practices badge, Scorecard fixes, pinned CI tools updated by Renovate.

## Acceptance

- [x] What 0.9.0 shipped verified with the published commands: npm provenance and signatures, the GitHub Release bundle, SBOM
      and checksums, the image signature and attestations (`docs/dev/releasing.md`, "Verify a release")
- [x] Scorecard workflow, results in code scanning; its findings that the repository can fix are fixed
- [ ] First Scorecard run on `main` green and published (owner decision 2026-12-24: publish, with a README badge)
- [x] Renovate updates every pinned tool: gitleaks with its checksum, the ZAP image; pnpm in the Docker build follows
      `packageManager`
- [x] harden-runner blocks where the recorded runs give the full host list (`docs/dev/releasing.md`)
- [ ] Owner: OpenSSF Best Practices submitted from `docs/security/best-practices.md`
- [ ] Ruleset for `main` applied from `.github/rulesets/main.json` (approved by the owner, 2026-12-24)
- [x] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk

No changeset: the npm package does not change.
