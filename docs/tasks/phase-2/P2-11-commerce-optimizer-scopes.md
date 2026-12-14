---
id: P2-11
title: Commerce Optimizer scopes
status: done
depends: [P2-10]
adr: ADR-0013
---

# P2-11: Commerce Optimizer scopes

Only if the ADR from P2-10 accepts it: let a scope target a catalog view.

## Acceptance

- [x] New API kind and scope fields in env and YAML config; hosts added to `livesearch/endpoints.ts`
- [x] Fake extended; every storefront tool either supports the kind or refuses it with a clear error
- [x] `whoami` and `doctor` report the kind; configuration guide updated; changeset added
- [x] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk

## Notes (first version)

- Scope is a union (`CommerceScope` | `OptimizerScope`) keyed by `api`. Env: `LB_API=optimizer` with
  `LB_OPTIMIZER_REGION`, `_TENANT_ID`, `_VIEW_ID`, `_PRICE_BOOK_ID`, `_POLICIES`; YAML: `region`, `tenantId`, `viewId`,
  `priceBookId`, `policies`. Public views only; a key, token or commerce-only setting on an optimizer scope fails startup.
- On an optimizer scope: `whoami`, `search_products`, `get_facets`, `get_product`, `get_product_variants` (with
  `refine`) and `list_search_attributes` run; `category_path` must be path-shaped. Refused with `LB_INPUT_INVALID`:
  `list_categories` (Optimizer has `categoryTree`, deliberately not implemented in this version),
  `get_search_suggestions`, `check_search_queries`, `diagnose_product_visibility`, `diagnose_facet`,
  `scan_listing_quality`, `compare_search_scopes`, and `customer_group` / `customer_groups` everywhere.
- Left to verify with a sandbox: see "What the code assumes" in `docs/RESEARCH.md`. The description of
  `get_product_variants` still says "Catalog-service scopes only"; it should also name optimizer (left for P2-17,
  which owns the tool descriptions).
