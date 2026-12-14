---
id: P2-04
title: Resolve a configurable selection in get_product_variants
status: done
depends: [P1-06]
adr: ADR-0007
---

# P2-04: Resolve a configurable selection in get_product_variants

Make `get_product_variants` with `refine: true` (backed by `refineProduct`) say what a selection resolves to: the child product or the options still to choose.

**Decision:** no `selected_options` argument. `get_product_variants` already takes `option_ids` and `refine`, backed by the `LbRefineProduct` document; this task improves that output instead.

## Acceptance

- [x] `LbRefineProduct` (already typed and in the schema contract test) now also selects `inStock`, `addToCartAllowed`, `lowStock` and option value `inStock`, all valid against the catalog-service snapshot
- [x] Output says which options remain and whether the selection resolves to a sellable child (price, stock)
- [x] No new argument; existing calls unchanged (a complete selection still returns the child). Changeset added
- [x] Fake, behaviour and hostile tests
- [x] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk

## Notes

- Output: summary says sellable / not sellable / N option(s) still to choose; blocks `product` (with `inStock`, `addToCartAllowed`) and `remaining options`; structured `resolved`, `sellable`, `remainingOptionCount`, `remainingOptions`.
- The fake jacket gained a second option (colour) so a partial selection exists; size L children are out of stock. Whether the real service answers a partial selection with the parent view and its open options is to-verify on a sandbox.
