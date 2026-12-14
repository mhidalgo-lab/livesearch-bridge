---
'livesearch-bridge': minor
---

New `check_search_queries` tool: runs up to 20 search phrases in one scope and customer group and reports, per
query, the result count, zero-result flag, top SKUs, the rank of expected SKUs (`expect_skus`, `max_rank`),
`min_results`, suggestions when nothing matches, and pass or fail, plus overall counts. Costs up to 20 Live Search
requests (one per query, the category tree included); queries beyond the budget are reported as not run.
