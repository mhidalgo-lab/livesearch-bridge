# Performance and cost

What a call costs in time, memory and upstream requests on each host: the local stdio server, the team server
(`serve`) and the Cloudflare Worker. Use it to choose a host and to size it. The figures are **our own overhead**: the
upstream here is a stand-in on the same machine that answers almost at once, so in real use add the time Live Search
and Catalog Service take to answer, which is normally most of the wait.

## Results

<!-- BEGIN GENERATED: pnpm bench:hosts -->

Measured on 2026-12-24 with version 0.9.0, Node 24.16.0, linux x64 (WSL2), Intel(R) Core(TM) i7-10750H CPU @ 2.60GHz, 3 cores and
12 GiB of memory available to the system. One-minute load average: 2.17 before the run,
6.79 after it (the run itself adds load). 100 samples per figure after a warm-up.

**The machine was not idle when the run started, so read these figures as upper bounds.**

### Latency per call

Milliseconds, p50 / p95, one call at a time, response cache off unless the column says so.

| Call | stdio | stdio, cached | `serve` | Worker, local workerd | Result size |
|---|---|---|---|---|---|
| `tools/list` | 0.8 / 5.4 | 0.6 / 1.5 | 3.3 / 4.9 | 18 / 32 | 23.5 KiB |
| `whoami` | 6.7 / 17 | 2.7 / 4.5 | 4.5 / 6.2 | 21 / 34 | 2.3 KiB |
| `search_products` | 3.4 / 9.5 | 0.6 / 0.9 | 4.4 / 8.8 | 19 / 28 | 1.4 KiB |
| `get_search_suggestions` | 3.4 / 7.7 | 2.0 / 3.2 | 4.7 / 9.8 | 20 / 29 | 4.3 KiB |
| `get_facets` | 2.9 / 8.4 | 0.5 / 0.8 | 5.4 / 14 | 18 / 27 | 1.3 KiB |
| `list_search_attributes` | 2.2 / 5.6 | 0.4 / 0.7 | 7.7 / 19 | 15 / 20 | 1.7 KiB |
| `list_categories` | 2.2 / 5.8 | 0.6 / 1.1 | 6.9 / 23 | 16 / 25 | 2.7 KiB |
| `get_product` | 1.8 / 3.5 | 0.5 / 0.8 | 6.4 / 16 | 16 / 23 | 2.6 KiB |
| `get_product_variants` | 1.9 / 4.4 | 0.4 / 0.8 | 9.1 / 71 | 17 / 25 | 1.1 KiB |
| `compare_search_scopes` | 3.5 / 7.1 | 0.6 / 1.0 | 8.9 / 26 | 21 / 32 | 1.1 KiB |
| `check_search_queries` (8 phrases) | 7.8 / 18 | 0.6 / 1.0 | 18 / 42 | 32 / 48 | 2.8 KiB |
| `check_search_queries` (20 phrases) | 13 / 23 | 0.8 / 1.0 | 29 / 91 | 74 / 109 | 5.3 KiB |
| `scan_listing_quality` | 1.7 / 3.4 | 0.5 / 0.9 | 11 / 29 | 19 / 29 | 2.2 KiB |
| `diagnose_facet` | 3.0 / 5.5 | 0.5 / 0.7 | 13 / 47 | 39 / 86 | 3.2 KiB |
| `diagnose_product_visibility` | 5.3 / 9.8 | 0.9 / 1.2 | 35 / 70 | 111 / 195 | 2.4 KiB |

### Startup, memory and size

| | stdio | `serve` | Worker, local workerd |
|---|---|---|---|
| Start to first answer | 320 ms (p95 717), process start to `initialize` | 333 ms, process start to `/healthz` | 346 ms, first request of an instance; 414 ms when it also creates the database |
| Memory after start (RSS) | 94 MiB | 115 MiB | not measured |
| Peak memory of the run (RSS) | 316 MiB | 357 MiB | not measured |
| Script size | | | 2830 KiB (579 KiB gzip) |

### `serve` under load

`search_products` from one user, each client sending its next call as soon as the last one is answered.

| Concurrent clients | Calls per second | Latency p50 / p95, ms |
|---|---|---|
| 1 | 167 | 4.7 / 12 |
| 4 | 296 | 12 / 24 |
| 16 | 197 | 66 / 154 |

### Upstream requests per call

"Declared" is the most one call can make (ADR-0009). "Measured" is what the benchmark call made, with the cache off;
the benchmark covers the default tools, not the opt-in groups or the monitors.

| Tool | Group | Declared | Measured |
|---|---|---|---|
| `whoami` | core | 1 | 1 |
| `search_products` | search | 3 | 1 |
| `get_facets` | search | 3 | 1 |
| `list_search_attributes` | catalog | 1 | 1 |
| `list_categories` | catalog | 1 | 1 |
| `get_product` | catalog | 3 | 1 |
| `get_product_variants` | catalog | 1 | 1 |
| `diagnose_product_visibility` | diagnostics | 10 | 6 |
| `compare_search_scopes` | diagnostics | 4 | 2 |
| `get_search_suggestions` | search | 1 | 1 |
| `diagnose_facet` | diagnostics | 8 | 2 |
| `scan_listing_quality` | diagnostics | 6 | 1 |
| `check_search_queries` | search | 20 | 20 |
| `list_monitors` | search | 0 | not measured |
| `get_monitor_history` | search | 0 | not measured |
| `list_synonyms` | admin | 1 | not measured |
| `get_search_performance` | admin | 1 | not measured |
| `list_merchandising_rules` | admin | 10 | not measured |
| `get_merchandising_rule` | admin | 1 | not measured |
| `explain_query_rules` | admin | 3 | not measured |
| `get_facet_config` | admin | 4 | not measured |
| `create_synonym_group` | writes | 4 | not measured |
| `update_synonym_group` | writes | 4 | not measured |
| `delete_synonym_group` | writes | 4 | not measured |
| `create_search_rule` | writes | 6 | not measured |
| `update_search_rule` | writes | 6 | not measured |
| `set_search_rule_status` | writes | 6 | not measured |
| `delete_search_rule` | writes | 4 | not measured |
| `set_category_rule` | writes | 6 | not measured |
| `delete_category_rule` | writes | 6 | not measured |
| `list_changes` | writes | 0 | not measured |
| `undo_change` | writes | 4 | not measured |

### What a month on Workers Paid costs

List prices read on 2026-12-24: $5 a month, then $0.30 per million requests above 10 million,
$0.02 per million CPU milliseconds above 30 million and $1.00 per million D1 rows written above 50
million. Assumed per tool call: 1 request, 9.4 ms of CPU and 4 rows written.

| Tool calls a month | Estimate |
|---|---|
| 100 000 | $5.00 |
| 1 000 000 | $5.00 |
| 10 000 000 | $6.28 |

<!-- END GENERATED -->

These estimates leave out D1 rows read and storage, Durable Objects, taxes, and anything else on the account. The CPU
per call is the median of `whoami` on the staging Worker below; tools that make many upstream requests use more. The
rows written are the estimate of the [Cloudflare guide](cloudflare.md#costs), not a measurement.

## The Worker on Cloudflare

The local workerd column above runs the real bundle, but not Cloudflare's network, its machines or its D1. These figures
come from a staging Worker on a **Workers Free** account, measured on **2026-12-15** with the code of 0.4.0, one request
at a time from a client in South America, 30 samples per type
([ADR-0016](../adr/0016-worker-host.md), "Staging results"). They were **not measured again** for this page, so a
later version may differ.

| Request | CPU p50 / p75, ms |
|---|---|
| `tools/list` | 7.1 / 9.4 |
| `whoami`, with one upstream request | 9.4 / 10.8 |
| `search_products`, refused upstream (12 sampled rows) | 5.6 / 9.1 |
| First request of an instance | 34 to 123 (4 instances) |

Seen from that client, `tools/list` took 516 ms at the median (p95 580 ms) with the default rate limiter and 671 ms
(p95 752 ms) with the Durable Object limiter; most of it is the round trips to D1, so the location of the database
matters more than anything the Worker does. Tools that need a catalog were not measured on the platform.

Limits that bear on this, from Cloudflare's [Workers limits](https://developers.cloudflare.com/workers/platform/limits/),
[Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/) and
[D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/) pages, read on 2026-12-24:

| | Workers Free | Workers Paid |
|---|---|---|
| CPU time per request | 10 ms | 30 s by default, up to 5 min |
| Requests | 100 000 a day | 10 million a month included |
| Outgoing requests per invocation | 50 | 10 000 by default |
| D1 rows written | 100 000 a day | 50 million a month included |

The CPU medians sit close to Free's 10 ms, so Free suits a trial and Paid suits a team.

## How it is measured

`pnpm bench:hosts` builds the project, runs everything below and rewrites this page.

- **Upstream:** the synthetic store the tests use, behind HTTP on loopback in a process of its own (inside the
  benchmark's process for the Worker).
- **stdio:** the built command, spoken to with plain JSON-RPC lines. Startup is the time from starting the process to
  the answer to `initialize`, over 20 starts.
- **`serve`:** the built command with a SQLite file on disk, one user, one workspace, and authentication, access checks
  and the audit write in every call. The rate limits are raised as far as the settings allow; the limit on concurrent
  upstream requests per credential keeps its default of 5.
- **Worker:** the real bundle in workerd (Miniflare) with a local D1 database and the `paid` preset, since `free` hides
  the two most expensive tools.
- **Result size:** the JSON of the result as the client receives it, which is roughly what the model has to read.
- **Percentiles** are nearest-rank. Memory is the resident set the kernel reports, on Linux only.

## What the figures do not say

- They come from one machine and one run. Compare the columns and the order of magnitude, not single milliseconds.
- The catalog has a handful of products. Real results are larger, so parsing and result sizes grow with your catalog
  and with the number of rows you ask for.
- The load generator, the stand-in upstream and the server share the same cores, so the throughput of `serve` is lower
  than a machine of its own would give.
- `serve` under load is measured with a single user on a single credential.
