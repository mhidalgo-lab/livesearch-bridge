---
id: P2-05
title: Tool: check_search_queries
status: todo
depends: [P1-06]
adr: ADR-0009
---

# P2-05: Tool: check_search_queries

A search quality check: run a list of phrases (with optional expectations) in one scope and report what shoppers would get. The basis of saved monitors in phase 9.

## Acceptance

- [ ] Input: up to 20 queries, each with `phrase`, optional `category_path`, `expect_skus`, `max_rank`, `min_results`
- [ ] Per query: result count, zero-result flag, rank of each expected SKU (or absent), top N SKUs, suggestions when zero results; overall pass/fail counts
- [ ] Cost equals the number of queries (ceiling 20); description states the cost; the budget stops early with a partial result naming the queries not run
- [ ] Queries run with bounded concurrency through the per-credential limiter
- [ ] Behaviour, hostile and router eval coverage
- [ ] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
