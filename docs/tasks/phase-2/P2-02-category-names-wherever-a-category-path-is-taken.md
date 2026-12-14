---
id: P2-02
title: Category names wherever a category path is taken
status: done
depends: [P2-01]
adr: ADR-0011
---

# P2-02: Category names wherever a category path is taken

Shoppers and merchandisers name categories ("women's jackets"), not URL paths. Resolve a name or partial path to `categoryPath` from the cached tree.

## Acceptance

- [x] Shared resolver used by `search_products`, `get_facets`, `diagnose_product_visibility` and new tools taking `category_path`
- [x] Exact path wins; then exact name; then a unique fuzzy match. Several candidates give `LB_AMBIGUOUS` with the candidates inside the envelope
- [x] Resolution counts toward the declared cost (at most 1 extra request, 0 when cached)
- [x] Tests for ambiguity, unknown names and names that are hostile text
- [x] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
