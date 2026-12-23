---
id: P2-03
title: Tool: get_search_suggestions
status: doing
depends: [P1-06]
adr: ADR-0008
---

# P2-03: Tool: get_search_suggestions

What a shopper sees while typing: query suggestions, related terms and the first few products, as the storefront search popover shows them.

## Acceptance

- [x] RESEARCH.md row added, tagged to-verify: which API kind returns `suggestions` and `related_terms`, and for how short a phrase. Written without sandbox access; verify on a sandbox before marking it verified (then set this task to done)
- [x] Returns suggestions, related terms and up to 8 products for a partial phrase, per scope and customer group; cost 1
- [x] Suggestions and terms are upstream strings: inside the envelope only
- [x] Behaviour, hostile and router eval coverage
- [x] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk

## Notes

- Two typed documents (`LbSearchSuggestions` for catalog-service, `LbSearchSuggestionsStorefront` for the search API) chosen by `scope.api`; one request, customer group sent in `context`. Arguments: `phrase`, `scope`, `customer_group`, `limit` (1-8), `format`.
- The fake derives suggestions and related terms from catalog names. Real behaviour is unverified: when nothing comes back the tool says so in a note.

- 2026-12-23: on a testing data space, Catalog Service fills `suggestions` for a two-letter phrase. The `search` API kind is still
  open: that data space has no index on the sandbox Live Search gateway ("No index was found for this request").
