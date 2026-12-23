---
id: P1-07
title: Spike follow-ups (storefront)
status: blocked
depends: [P0-02]
adr: ADR-0009
---

# P1-07: Spike follow-ups (storefront)

Open points from the storefront spike (`spikes/livesearch-api/RESULTS.md`).

## Acceptance

- [ ] Check whether `products(skus:)` hides products a customer group may not see, on a catalog that restricts
      products by group. Record the answer in `docs/RESEARCH.md` and align `FakeLiveSearch` and the
      `get_product` notes with it
- [ ] Retest spike question 7 (customer-group header vs `productSearch` `context`) on a catalog with group-specific
      prices. Not urgent: the server always sends the same group in both
- [x] Before any categories tool: cap rows and bytes (`categories` returns every category in one response, tens of
      thousands of rows on a large catalog) and give it a declared cost and paging of its own
- [ ] Find the exact `page_size` ceiling between 501 and 1000 only if a tool ever needs more than 500 rows

Blocked (2026-12-23): the first two points need a catalog that restricts products or prices by customer group.
