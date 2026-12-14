---
id: P2-05
title: Tool: check_search_queries
status: done
depends: [P1-06]
adr: ADR-0009
---

# P2-05: Tool: check_search_queries

A search quality check: run a list of phrases (with optional expectations) in one scope and report what shoppers would get. The basis of saved monitors in phase 9.

## Acceptance

- [x] Input: up to 20 queries, each with `phrase`, optional `category_path`, `expect_skus`, `max_rank`, `min_results`
- [x] Per query: result count, zero-result flag, rank of each expected SKU (or absent), top N SKUs, suggestions when zero results; overall pass/fail counts
- [x] Cost equals the number of queries (ceiling 20); description states the cost; the budget stops early with a partial result naming the queries not run
- [x] Queries run with bounded concurrency through the per-credential limiter
- [x] Behaviour, hostile and router eval coverage
- [x] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk

## Decisions

- Group `search`: it runs product searches and returns their ranking; `diagnostics` explains why a SKU is missing.
- Cost ceiling 20 includes the category tree read (once per call, before any query). With category names a call can therefore run at most 19 queries cold; the rest are reported as not run, by index.
- Default `max_rank` is 20 and default `min_results` is 1; top SKUs shown per query: 5.
