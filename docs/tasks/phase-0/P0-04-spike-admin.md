---
id: P0-04
title: Spike: admin API (for phase 4)
status: done
depends: [P0-02]
adr: ADR-0006
---

# P0-04: Spike: admin API (for phase 4)

## Acceptance

- [x] JWT / Services Connector credential flow understood and written up
- [x] Read operations for synonyms, rules, facets and analytics listed
- [x] ADR for the admin group drafted: moved to P7-01, which now starts from the results

Notes:

- The harness is in `spikes/livesearch-admin/` (see its README). It has two steps:
  - `discover.ts` reads a local Adobe Commerce install's Services Connector and Live Search modules, offline, and
    writes names only;
  - `probe.ts` makes read-only calls to the admin GraphQL, through a guard that allows only POSTed queries to one
    https Adobe host.
- Adobe's public documentation does not describe this surface. That is why the spike starts from the modules that
  call it.
- The owner runs it locally against a sandbox data space (pending decision 1 of phase 0). The answers go in
  `spikes/livesearch-admin/RESULTS.md`, behaviour only. The ADR follows in P7-01.
- Run on 2026-12-20 against the production gateway with Testing-type data spaces. Answers in
  `spikes/livesearch-admin/RESULTS.md`; platform facts in `docs/RESEARCH.md` (admin API section).
- Two findings shape P7-01:
  - the Services Connector key pair can write (11 mutations) and no read-only credential exists;
  - the key pair reaches every data space of its Commerce project: the environment id selects a space, it does not
    limit access. The bridge has to enforce read-only and pin the environment itself.
- Catalog sync status is not on this surface (P7-08 needs another source).
