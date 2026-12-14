---
id: P2-18
title: Phase 2 review and release 0.2.0
status: doing
depends: [P2-01, P2-02, P2-05, P2-06, P2-07, P2-17]
adr: ADR-0001
---

# P2-18: Phase 2 review and release 0.2.0

Close the phase the same way every phase closes.

## Acceptance

- [x] Consistency pass: argument and output naming, paging and limit parity, honest costs, hostile coverage for every tool
- [ ] Live suite run on the sandbox for every new tool; RESEARCH.md tags updated
- [x] LESSONS-LEARNED.md updated; tool reference regenerated; 0.2.0 released
- [x] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk

## Progress (2026-12-14)

- Code review and security audit of the phase done; findings fixed (`fix: address phase 2 review…`,
  `fix(cli): validate keys…`). Hostile test now asserts it covers every tool; `scan_listing_quality` gained `format`.
- LESSONS-LEARNED.md updated (L-007, L-008, L-014, L-015, L-032, L-033, L-105); tool reference regenerated.
- 0.2.0 released 2026-12-14: npm `latest` with provenance, GitHub release v0.2.0, MCP Registry entry marked latest;
  the published package passes the stdio smoke test from a clean install.
- Open: the live suite on the sandbox (needs `LB_LIVE_*` credentials), then the RESEARCH.md to-verify tags
  (P2-03 suggestions, P2-11 Commerce Optimizer). This task stays `doing` until then.
