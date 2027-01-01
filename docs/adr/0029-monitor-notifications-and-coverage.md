# ADR-0029: Monitor notifications that survive, and lost coverage

- Status: Accepted (2027-01-01)
- Date: 2027-01-01
- Amends: ADR-0022 (webhook delivery, and what is reported)

## Context

ADR-0022 sends a notification in the run that found the change, up to three times within seconds, and then drops it.
Only changes are reported, so a regression whose notification was lost is never announced again. And a monitor that is
paused, or whose runs all fail, sends nothing: silence looks like health.

## Decision

- **Outbox.** A notification is stored in `monitor_outbox` in the same batch as the run (or the pause) that made it, and
  removed when it is delivered or given up. The run still sends it at once.
- **Retries.** When that fails, each monitor tick sends up to three waiting notifications: after 5 minutes, then after as
  long as it has waited, at most 3 hours, for one day. A conditional update gives each to one process. An answer of our
  own checks (host not listed, private address) is final.
- **At least once.** A process can stop between the delivery and its record, so a receiver may see one twice.
  `LB-Webhook-Id` is the same every time. Order is not kept; `at` says when it happened.
- **Dropped** when its turn comes and the workspace or the monitor is disabled, the webhook is gone, or the queries
  changed (positions would name other queries).
- **Coverage.** Three runs in a row that could not check every query (two when they are a day or more apart) report the
  monitor as `lost`, once; the next run that checks everything reports `restored`. A pause reports `lost` at once, except
  for a disabled workspace, which sends nothing. This is never a regression: it is the `health` field of the body, and the
  type is `monitor.health` when no rule changed.
- The body still holds only ids, counts, statuses, our own codes and positions.

## Consequences

- Schema version 14. An older build does not open the database after the upgrade.
- Receivers get a new `type` and a new field. One that handles `monitor.transitions` only should ignore other types.
- A server that is down sends nothing, and neither does a monitor whose ticks do not run: watch `/healthz` from outside.
- The Worker makes up to 13 more database queries in a tick with waiting notifications, one in a tick without.
