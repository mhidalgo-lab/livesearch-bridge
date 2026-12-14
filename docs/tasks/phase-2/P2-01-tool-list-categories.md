---
id: P2-01
title: Tool: list_categories
status: todo
depends: [P1-07]
adr: ADR-0009
---

# P2-01: Tool: list_categories

The category tree a shopper sees in a scope and customer group. `categories` returns every category in one response, so this tool is the first that must cap rows and bytes before shaping (P1-07).

## Acceptance

- [ ] Byte and row caps applied before parsing and before shaping; truncation reported as partial with a note
- [ ] Arguments: `parent_path`, `depth`, `contains`, `scope`, `customer_group`, `limit`, `cursor`, `format`; paging is ours, over the capped response
- [ ] Declared cost 1; the tree is cached per scope and group in `SharedServices` (see P2-15)
- [ ] Behaviour tests on a large fake tree (tens of thousands of rows), hostile entry, router eval case
- [ ] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
