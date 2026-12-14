---
id: P2-08
title: Compare customer groups
status: todo
depends: [P1-06]
adr: ADR-0011
---

# P2-08: Compare customer groups

Prices, visibility and categories differ by customer group. Let a caller compare groups without configuring a scope for each.

## Acceptance

- [ ] `compare_search_scopes` accepts `customer_groups` (2-3) for one scope as an alternative to `scopes`
- [ ] `get_product` accepts `customer_groups` and returns price and availability per group; cost = groups
- [ ] Output shows group names when configured, the id otherwise, never only the hash
- [ ] Tool reference regenerated; changeset added
- [ ] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
