# ADR-0025: MCP Tasks and MCP Apps

- Status: Accepted (2026-12-23)
- Date: 2026-12-23

## Context

Query checks, listing scans and comparisons make many upstream requests, and their results are tables that are easier to
read as charts. The protocol has an extension for each: Tasks (`io.modelcontextprotocol/tasks`, 2026-07-28) and Apps
(`io.modelcontextprotocol/ui`, 2026-01-26). Both are optional for a client. ADR-0005 keeps the server free of session
state, and a Cloudflare Worker may keep working for only 30 seconds after it answered.

## Decision

### Both are offered only to clients that declare them

Every other client gets the same `tools/list` and the same synchronous results as before. `LB_TASKS=off` and
`LB_APPS=off` switch each one off; both are on by default.

### Tasks

- `check_search_queries`, `scan_listing_quality` and `compare_search_scopes` run as tasks. Only a read tool can; the
  registry refuses the flag elsewhere.
- The SDK's `TasksExtension` answers the protocol. Records are in memory on stdio and in the shared database (table
  `mcp_tasks`) on `serve` and the Worker, where a task ends by one conditional update: a cancelled, expired, lost or
  finished task is never overwritten.
- A task belongs to the user, the workspace and the credential (token or OAuth connection) that made it. A foreign,
  expired and unknown id answer the same. Every `tasks/*` request is authenticated and resolved like a tool call, and
  the record is given only while the caller still holds the tool and every scope it read.
- Budgets, limits, quotas, the audit row and telemetry are those of the synchronous call. A `tasks/*` request costs
  one rate unit and writes no audit row of its own. After a cancel no further upstream request is sent.
- A task can be read for 10 minutes; the row is deleted soon after (every 5 minutes on `serve`, with the next task made,
  and hourly on the Worker). A caller has at most 3 working and 20 kept; past a cap, or when the record cannot be
  written, the call runs synchronously. A stored result is at most 256 KiB, else the task fails.
- A task stopped by a cancel or a time-out is recorded as `LB_CANCELLED`, a new error code.
- Status messages are our own words. There are no `notifications/tasks`: the SDK does not send them, so clients poll.

### On a Worker

The work goes on under `ctx.waitUntil`. A task is stopped after 25 seconds and reported as failed, inside the
platform's 30. An isolate that dies first leaves no outcome, so a working task has a lease of 60 seconds, renewed by
the work; after it the next read reports the task as failed. The tools can all run this way within their budgets; on
the Free plan `check_search_queries` is already hidden by its cost. A JSON-RPC batch is never turned into tasks.

### The view

One self-contained HTML document, `ui://livesearch-bridge/results.html`, linked by `_meta.ui.resourceUri` from
`get_facets`, `compare_search_scopes` and `check_search_queries`. It is a constant of ours with a content security policy
that allows its own two blocks by hash and nothing else. It reads the structured result from the host and writes it
with `textContent`. It is not listed by `resources/list`.

## Consequences

- ADR-0005's "no features that require sessions" holds: a task is a record with an owner, not a session, and any
  process of a deployment can answer for it. The one local thing is the handle that stops running work at once; another
  process notices a cancel at the next upstream request or heartbeat.
- The database now holds tool results, with catalog text, unencrypted, for minutes (THREAT_MODEL T75).
- Over HTTP the view is offered to 2026-07-28 clients only: a stateless server never sees the capabilities an older
  client sent at `initialize`. On stdio both eras get it.
- The tasks capability is also visible in an older `initialize` answer. Such a client cannot declare it, so nothing
  changes for it.
- A task that cannot finish on a Worker says so; the person asks for less or turns tasks off.
- Cost: about 37 KiB more in the Worker bundle (10 KiB compressed), of which the view document is 8 KiB, and about 200
  bytes in `tools/list` for clients that render the view.
