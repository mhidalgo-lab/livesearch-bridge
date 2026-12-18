---
id: P0-04
title: Spike: admin API (for phase 4)
status: doing
depends: [P0-02]
adr: ADR-0006
---

# P0-04: Spike: admin API (for phase 4)

## Acceptance

- [ ] JWT / Services Connector credential flow understood and written up
- [ ] Read operations for synonyms, rules, facets and analytics listed
- [ ] ADR for the admin group drafted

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
