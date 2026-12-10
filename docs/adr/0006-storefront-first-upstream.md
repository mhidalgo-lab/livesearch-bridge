# ADR-0006: Storefront first; credential tiers

- Status: accepted
- Date: 2026-12-10

## Context

Live Search exposes storefront GraphQL (public API key, read-only) and an admin surface (private key, JWT;
synonyms, rules, facets, analytics). The admin surface needs credentials that can change a production store.

## Decision

- v1 uses only the storefront services: Catalog Service GraphQL (default, `LB_API=catalog-service`) and Live
  Search GraphQL (`LB_API=search`), production or sandbox (`LB_ENVIRONMENT`).
- Credential tiers: **storefront** (API key; v1), **admin read** (Commerce Services credential; phase 4, opt-in
  `admin` group, off by default), **admin write** (phase 6, opt-in `writes` group, approval pipeline).
- A tier's tools are only registered when its credential is configured and its group is selected.

## Consequences

Most diagnosis questions are answerable with storefront data. Admin features wait for the spike (item 8).
