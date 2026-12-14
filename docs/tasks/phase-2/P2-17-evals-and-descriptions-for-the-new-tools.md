---
id: P2-17
title: Evals and descriptions for the new tools
status: doing
depends: [P2-03, P2-05, P2-06, P2-07]
adr: ADR-0008
---

# P2-17: Evals and descriptions for the new tools

Every new tool must be picked for the right question and not for the wrong one.

## Acceptance

- [x] Router eval cases for every new tool, including near-miss cases between similar tools
- [ ] One LLM eval run with Claude recorded in `docs/dev/evals.md`; descriptions tuned from the misses
- [x] A CI check on the size of `tools/list` with all groups selected, with headroom
- [x] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk

## Notes

- 2026-12-14: router eval at top-1 0.951, top-3 1 over 61 cases after tuning `search_products`, `get_facets`,
  `list_search_attributes`, `get_product` and `diagnose_product_visibility` descriptions. `tools/list` is about
  23.6 KB for 13 tools; the budget in `catalogue.test.ts` and `smoke-stdio.ts` is now 30 000 bytes.
- Open: the LLM eval run with Claude needs a Claude API account (`pnpm eval:llm`); none was available in this
  session.
