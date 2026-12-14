---
id: P2-09
title: Storefront deep links
status: done
depends: [P1-06]
adr: ADR-0011
---

# P2-09: Storefront deep links

Give people a link to check what the tool saw: the product page, the search results page and the category page of the scope's storefront.

## Acceptance

- [x] Optional `storefront_url` per scope (`LB_STOREFRONT_URL` for the default scope); links only when it is set
- [x] Links are built by us from the configured base and validated values; an upstream URL is used only when its origin equals the configured base
- [x] Search and category page paths configurable per scope with sensible defaults; documented in the configuration guide
- [x] Links appear in structured content and in our notes, never inside the untrusted block
- [x] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
