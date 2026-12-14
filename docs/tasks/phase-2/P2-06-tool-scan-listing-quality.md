---
id: P2-06
title: Tool: scan_listing_quality
status: done
depends: [P1-06]
adr: ADR-0008
---

# P2-06: Tool: scan_listing_quality

Find what is wrong with a search or category listing: items without view data, without a price for the group, out of stock near the top, without an image or URL, or visible in the wrong context.

## Acceptance

- [x] Reads up to N pages (cost = pages plus one request for the category tree: declared 6) of a phrase or category in a scope
- [x] Findings grouped by kind with counts and example SKUs; facts the response does not carry are reported as unknown, not as fine
- [x] Notes point to `diagnose_product_visibility` for single SKUs
- [x] Behaviour tests with a fake catalog seeded with each defect; hostile and router eval coverage
- [x] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
