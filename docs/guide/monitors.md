# Search quality monitors

A monitor runs a saved query check on a schedule and tells you when a query starts or stops failing. It is
[`check_search_queries`](../reference/tools.md), with the same queries, run by the server itself
(ADR-0022). Monitors exist on the team server (`serve` and the Worker), not on stdio.

A monitor belongs to one **stored** workspace and one of its scopes. Pass-through workspaces and members' personal scopes
have none. Owners and administrators manage monitors, in the panel (**Monitors**), with the CLI or through the admin API
(`/admin/v1/monitors`).

## Make one

`monitor.json`:

```json
{
  "queries": [
    { "phrase": "tent", "expect_skus": ["TENT-2P"], "max_rank": 5 },
    { "phrase": "rain jacket", "min_results": 3 }
  ],
  "rules": { "countChangePercent": 30 }
}
```

```sh
livesearch-bridge admin monitors create --workspace shop --scope default --name "Top queries" --every 6h --file monitor.json
livesearch-bridge admin monitors list
livesearch-bridge admin monitors history <id>
```

The file takes `queries`, `rules`, `customerGroup`, `name`, `scope`, `every` and `webhookUrl`. Schedules: `1h`, `6h`,
`12h`, `24h`, `7d`. The first run is due at once. A server holds at most 100 monitors, 20 per workspace.

## What a run costs

One upstream request per query, plus one when a query has a `category_path`. That must fit in the workspace's call
budget (on the Workers Free plan it is 8, so at most 8 queries, or 7 with category paths). Runs count against the
workspace's daily quota and the key's rate limit like calls by people, and are never answered from the cache.

On the Workers Free plan one monitor runs every 5 minutes, at most 12 runs an hour across all monitors. Beyond that they
run less often than their schedule says, the longest waiting first. `serve` runs up to 5 a minute, a paid Worker 10 every
5 minutes.

## Rules

| Rule | Broken when | Default |
|---|---|---|
| `minResults` | a query returns fewer results than its `min_results` (1 when not set, so: none at all) | on |
| `expectedSkus` | an expected SKU is not within the query's `max_rank` (20 when not set) | on |
| `countChangePercent` | the result count differs from the baseline by more than this | off |

The **baseline** of a query is the result count of the first run, after its queries or rules were set, that returned
anything. It does not move. To accept today's numbers as the new normal, run
`admin monitors update <id> --reset-baseline`.

Each rule of each query is either broken or not. A run reports only the **changes**: `regressed` when a rule becomes
broken, `recovered` when it stops being broken. A query that is broken on the first run is reported then.

A run that cannot check a query (an upstream error, a partial answer, a refused quota) changes nothing for that query
and reports nothing. Its result is `partial`, or `error` when no query could be checked.

| Result | Meaning |
|---|---|
| `ok` | every query was checked and no rule is broken |
| `regressed` | at least one rule is broken |
| `partial` | some queries could not be checked; nothing is known to be broken |
| `error` | nothing could be checked |

## When a monitor stops checking

Silence should not look like health. When three runs in a row could not check every query (two with `24h` and `7d`), the
webhook says once that coverage is **lost**, and again when a run checks everything: **restored**. A pause is reported at
once, unless the workspace was disabled. This is separate from regressions: no rule changed. `missedRuns` in
`list_monitors` and the admin API counts such runs.

A server that is down reports nothing. Watch `/healthz` from outside as well.

## Paused monitors

Before each run the server checks that the workspace is enabled and stored, still offers `check_search_queries`, still
holds the scope, and that the scope's key opens. Otherwise the monitor is **paused**, shows why, and sends no query. Fix
the cause and enable it again (`admin monitors update <id> --enable`); it does not resume by itself.

## Webhook

Webhooks are off until the operator lists the receiving hosts:

```sh
LB_WEBHOOK_HOSTS=hooks.example.com,alerts.example.org
```

Exact host names only: no wildcard, port or IP address. The URL must use `https` on port 443, without a user name or
password, on one of those hosts. Redirects are not followed. On `serve` the host must resolve to public addresses only;
a receiver on a private network is not supported.

Set the URL in the panel, or without putting it in your shell history (its path may be a secret):

```sh
printf '%s' "$WEBHOOK_URL" | livesearch-bridge admin monitors update <id> --webhook-url-stdin
```

The answer shows the signing secret **once**. `admin monitors rotate-secret <id>` makes a new one. Afterwards only the
host of the URL is shown.

A request is sent when a run has at least one change, or when coverage is lost or restored:

```json
{
  "type": "monitor.transitions",
  "monitorId": "…",
  "workspaceId": "…",
  "runId": "…",
  "at": "2026-01-01T06:00:00.000Z",
  "status": "regressed",
  "counts": { "queries": 2, "checked": 2, "failing": 1, "regressed": 1, "recovered": 0 },
  "transitions": [{ "query": 0, "rule": "expected_sku", "state": "regressed" }],
  "health": null,
  "link": "https://bridge.example.com/admin/monitors/…"
}
```

It holds no names, phrases or SKUs; `query` is the position in the monitor's list, from 0. `link` is null without
`LB_PUBLIC_URL`.

`type` is `monitor.health` when no rule changed. Ignore types you do not know. `health` is null, or:

```json
{ "state": "lost", "reason": "unchecked", "code": "LB_UPSTREAM_TIMEOUT", "missedRuns": 3 }
```

`state` is `lost` or `restored`, `reason` is `unchecked`, `paused` or null, and `code` is the error code of the run or the
reason of the pause. For a pause `status` is `paused` and `runId` is null.

Delivery is tried up to three times at once (on a network error, a timeout of 10 seconds, 408, 429 or 5xx). A
notification that did not get through is kept, also over a restart, and tried again after 5 minutes and then less and less
often for a day. The history shows it as `pending`, then `delivered`, `failed`, or `dropped` when the monitor was disabled
or changed meanwhile. A receiver may get one twice, and not always in order: `LB-Webhook-Id` is the same every time, and
`at` is the time of the run.

### Check the signature

Each request carries `LB-Webhook-Timestamp` (seconds) and `LB-Webhook-Signature`: `v1=` and the hex HMAC-SHA-256 of
`{timestamp}.{body}`, keyed by the secret as it was shown. Verify the raw body before parsing it, and refuse old
timestamps.

```js
import { createHmac, timingSafeEqual } from 'node:crypto';

export function verify(secret, headers, rawBody, now = Date.now()) {
  const timestamp = headers['lb-webhook-timestamp'];
  const given = Buffer.from(headers['lb-webhook-signature'] ?? '');
  if (!/^\d+$/.test(timestamp ?? '') || Math.abs(now / 1000 - Number(timestamp)) > 300) return false;
  const expected = Buffer.from(`v1=${createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex')}`);
  return given.length === expected.length && timingSafeEqual(given, expected);
}
```

## Ask an assistant

On a server with monitors, `list_monitors` and `get_monitor_history` are offered with the `search` group. They make no
upstream request and show only the monitors of the workspace you are connected to whose scope you can use.

## History and moving

Moving a monitor to another scope deletes its history, since the people of the new scope may not have had the old one.
The last 200 runs of each monitor are kept, and none older than `LB_AUDIT_RETENTION_DAYS`. `admin export` and `import` do
not carry monitors: create them again on the target, which makes new webhook secrets.
