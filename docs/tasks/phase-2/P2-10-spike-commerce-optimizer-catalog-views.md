---
id: P2-10
title: Spike: Commerce Optimizer catalog views
status: doing
depends: [P0-02]
adr: ADR-0006
---

# P2-10: Spike: Commerce Optimizer catalog views

Adobe's newer composable catalog serves storefront data by catalog view, policy and price book instead of website, store and store view. Find out whether a scope can describe it.

## Acceptance

- [x] Public facts written to RESEARCH.md in our own words with sources, each tagged to-verify or verified
- [x] Endpoints, headers and the query shape compared with Catalog Service; differences listed
- [x] Recommendation: a third API kind for scopes, a separate mode, or out of scope; ADR drafted
- [x] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk

## Result

Docs only: no code, so no tests or changeset. THREAT_MODEL.md is not changed: nothing ships. The ADR notes the risks
(a host pattern for hard rule 7, header injection through policy names, JWT signing keys for private views).

- Facts: `docs/RESEARCH.md`, section "Commerce Optimizer (catalog views)". All `to-verify`: no sandbox access.
- Comparison and recommendation: [ADR-0013](../../adr/0013-commerce-optimizer-api-kind.md), status Proposed.
  Recommendation: a third API kind, public views first, after a sandbox check.

Status stays `doing`: the owner has not accepted or rejected ADR-0013. P2-11 is not decided here. Set `done` when
the ADR is accepted, rejected or superseded.
