---
id: P2-03
title: Tool: get_search_suggestions
status: todo
depends: [P1-06]
adr: ADR-0008
---

# P2-03: Tool: get_search_suggestions

What a shopper sees while typing: query suggestions, related terms and the first few products, as the storefront search popover shows them.

## Acceptance

- [ ] RESEARCH.md: which API kind returns `suggestions` and `related_terms`, and for how short a phrase (to-verify, then verified on sandbox)
- [ ] Returns suggestions, related terms and up to 8 products for a partial phrase, per scope and customer group; cost 1
- [ ] Suggestions and terms are upstream strings: inside the envelope only
- [ ] Behaviour, hostile and router eval coverage
- [ ] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
