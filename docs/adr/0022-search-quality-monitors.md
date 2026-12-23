# ADR-0022: Search quality monitors

- Status: Accepted (2026-12-23)
- Date: 2026-12-23

## Context

`check_search_queries` answers whether the queries that matter still find what they should. A store wants that asked on
a schedule and to be told when the answer changes. This needs state, a scheduler, and one new kind of outbound request.

The owner decided: notifications go to a webhook whose host the operator lists; https only, no redirects, private
addresses refused, the payload signed and free of catalog text.

## Decision

- **Where.** `serve` and the Worker. Not stdio. A monitor belongs to a stored workspace and one stored scope. Pass-through
  workspaces and personal scopes never have one. Owners and administrators manage them.
- **What runs.** A saved `check_search_queries` input, run by the tool's own code (`runQueryChecks`), under the
  workspace's daily quota, call budget, the credential rate limit and the response cap. No response cache. A run records
  one audit row (`check_search_queries`, no user) and counts in usage like a call.
- **Access at run time.** Workspace disabled, scope removed, the tool no longer offered or the key unusable: the monitor
  pauses with a reason and nothing is sent. Only enabling it again, which checks again, lifts a pause. Who created it
  does not matter: it belongs to the workspace.
- **Schedule.** 1h, 6h, 12h, 24h or 7d. A run is claimed with a conditional update that advances the next slot and takes a
  10 minute lease, so no slot runs twice and missed slots are not made up. `serve` ticks every minute. The Worker gets a
  second cron trigger, every 5 minutes, that only runs monitors: 1 per tick on Free, 10 on Paid.
- **Rules.** `min_results`, `expected_sku` (dropped from the results or below `max_rank`) and `count_change` (more than N
  percent from the baseline: the first non-empty count after the queries or rules were set). Each rule of each query is
  broken or not; only changes are reported. A query that could not be checked keeps its state, so an upstream failure or
  a refused quota is never a regression.
- **History.** Status, counts, ranks and transitions, no catalog text. At most 200 runs per monitor, and none older than
  the audit retention.
- **Webhook.** Hosts from `LB_WEBHOOK_HOSTS` only (exact names; empty: off), checked at save and at send. HMAC-SHA-256
  over `{timestamp}.{body}` with a secret per monitor, shown once. URL and secret are sealed (`monitor-webhook`); only the
  host is shown. Body: ids, counts, statuses, rule names, query positions and a panel link. On `serve` every address must
  be public and the connection goes to a checked one. A Worker's requests leave from the provider's network. Delivery is
  attempted up to three times in the run that found the change, then dropped; it never fails the run.
- **Tools.** `list_monitors` and `get_monitor_history`, no upstream cost, only on hosts that run monitors, only for
  monitors of the workspace and scopes the caller can reach.
- **Not moved** by `admin export` and `import`.

## Consequences

- Hard rule 7 is amended: one more set of destinations, the hosts of `LB_WEBHOOK_HOSTS`.
- A notification can be lost (receiver down, or the process stops between the run and the send). The history and the
  tools still show the change.
- The Worker uses two of the five cron triggers of a Free account.
