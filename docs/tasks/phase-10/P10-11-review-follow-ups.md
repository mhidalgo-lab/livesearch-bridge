---
id: P10-11
title: Review follow-ups: incomplete answers, cost and retries, monitor delivery
status: done
depends: [P9-03]
adr: ADR-0029
---

# P10-11: Review follow-ups

From a source review of the repository (2026-12-31). It does not replace P10-02.

## Acceptance

- [x] An answer with a null result, null items or a zero beside field errors is reported as unknown by
      `diagnose_product_visibility`, `diagnose_facet`, `check_search_queries`, `compare_search_scopes` and the monitors;
      positions count the items that came back empty
- [x] `cost` and retries no longer contradict each other (ADR-0028)
- [x] Monitor notifications survive a receiver outage and a restart; lost coverage is reported (ADR-0029)
- [x] Obsolete planning text removed from the roadmap, P2-10 and P2-12
- [x] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk

## Left open

- Named clients against a deployment: P6-08. B2B product and price restrictions: P1-07.
- `packages/http-app/src/admin/routes.ts` and `packages/storage/src/sql-storage.ts` are over 3000 lines. Split them by
  domain, as monitors and tasks already are, when a change touches one of their areas.
