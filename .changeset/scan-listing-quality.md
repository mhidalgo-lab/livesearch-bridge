---
'livesearch-bridge': minor
---

New `scan_listing_quality` tool: reads up to 5 pages of a phrase or category listing and reports products without
catalog view data, without a price for the customer group, out of stock in the first 10 positions, without an image or
URL, or visible in the wrong context, with counts and example SKUs. Facts the API does not return (the storefront
endpoint has no product view, so no stock or visibility) are reported as unknown, never as fine. Costs up to 6 Live
Search requests.
