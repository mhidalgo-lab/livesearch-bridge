# Telemetry

The bridge can send traces, metrics and logs about its own tool calls and upstream requests to an
[OpenTelemetry](https://opentelemetry.io/) collector. It is **off** until you set `LB_OTLP_ENDPOINT`, and it sends
nowhere else.

## Settings

| Variable | Meaning |
|---|---|
| `LB_OTLP_ENDPOINT` | Base URL of an OTLP/HTTP receiver that accepts JSON, for example `https://collector.example:4318`. `/v1/traces`, `/v1/metrics` and `/v1/logs` are appended. `https` is required, except for `127.0.0.1`, `localhost` and `[::1]`. No credentials, query or fragment. |
| `LB_OTLP_HEADERS` | Optional `name=value` pairs separated by commas, sent with every export, for example `authorization=Bearer abc123`. At most 10; a value cannot hold a comma. A secret: never logged, `doctor` only says that it is set. |

The standard `OTEL_EXPORTER_OTLP_*` variables are **not** read. Redirects are not followed, so give the final URL. Both
settings are read when the server starts; a bad value stops it.

### stdio

In the `env` block of your MCP client:

```json
{
  "LB_ENVIRONMENT_ID": "...",
  "LB_API_KEY": "...",
  "LB_OTLP_ENDPOINT": "http://127.0.0.1:4318"
}
```

What is waiting is sent when the client closes the server, for at most 3 seconds. A client that kills the process loses
the last few seconds.

### `serve`

```sh
LB_OTLP_ENDPOINT=https://collector.example:4318 \
LB_OTLP_HEADERS="authorization=Bearer $COLLECTOR_TOKEN" \
livesearch-bridge serve
```

Sends every 5 seconds or 512 spans, and once more at shutdown. There is no `_FILE` form of the headers yet.

### Cloudflare Worker

```sh
# wrangler.jsonc, under "vars":  "LB_OTLP_ENDPOINT": "https://collector.example"
wrangler secret put LB_OTLP_HEADERS
```

Each request sends what it recorded after its response, with `waitUntil`: at most one export per signal, so three
subrequests. They are not part of a call's budget. The collector must be reachable from the internet.

## What is sent

Resource: `service.name` (`livesearch-bridge`), `service.version`, `service.instance.id` (random, per process or
isolate), `lb.host` (`stdio`, `serve` or `worker`).

| Signal | Content |
|---|---|
| Span `tools/call <tool>` | One per tool call: `gen_ai.tool.name`, `lb.status`, `error.type` (the `LB_` code), `lb.upstream_requests`, `lb.cache_hits`, `lb.call_budget`, and `lb.task` on a call that ran as an MCP task. |
| Span `upstream <operation>` | A child for each attempt, retries included, with `lb.attempt`, `http.response.status_code` and `error.type`; a cache hit has `lb.cache_hit=true`. A request outside a tool call (a resource, a credential check) is its own trace. |
| Log record | One for each failed call: `tool call failed`, the tool, the code, `lb.fault` (`caller`, `upstream` or `server`), trace ids. Severity `WARN` for the caller's fault, else `ERROR`. No error message. |
| `lb.tool.calls` | Counter by tool, `lb.status`, `error.type`. |
| `mcp.server.operation.duration` | Histogram (seconds) by the same. |
| `lb.tool.budget.ratio` | Histogram of requests used divided by the call budget, by tool. |
| `lb.upstream.requests`, `lb.upstream.duration` | Counter and histogram by `lb.operation`, status and `error.type`. |
| `lb.cache.hits` | Counter by `lb.operation`. |
| `lb.telemetry.dropped` | Spans and log records that could not be delivered, by `lb.signal`. |

Never sent: search phrases, SKUs, filters, any argument or its name, catalog text, upstream error text, keys, tokens,
environment ids, scope or workspace names, users, email or IP addresses, URLs. There is no setting that adds them. An
incoming `traceparent` is ignored, and none is sent to Adobe.

Metrics use **delta** temporality. The queue holds 2,048 spans and 2,048 log records; a slow or unreachable collector
never slows a tool call, and what it does not take is not sent again.

A `GraphQL` error inside a successful HTTP answer shows on the tool span and counter, not on the upstream one. An HTTP
request refused before a tool runs (authentication, rate limit) is not recorded: see the access and audit logs.

## With Prometheus

Prometheus wants cumulative values, so convert them in an OpenTelemetry Collector (contrib build):

```yaml
receivers:
  otlp:
    protocols:
      http:
        endpoint: 0.0.0.0:4318
processors:
  delta_to_cumulative: {}   # "deltatocumulative" in older releases
exporters:
  prometheus:
    endpoint: 0.0.0.0:8889
service:
  pipelines:
    metrics:
      receivers: [otlp]
      processors: [delta_to_cumulative]
      exporters: [prometheus]
```

Add `traces` and `logs` pipelines for where you keep those. Put TLS and authentication in front of a receiver that is
not on loopback.

## Alert recipes

Metric names below are as the Prometheus exporter writes them by default; other backends keep the dotted names.

Error rate of tool calls above 5% for 10 minutes, leaving out mistakes in the arguments:

```promql
sum(rate(lb_tool_calls_total{lb_status="error", error_type!~"LB_(INPUT_INVALID|NOT_FOUND|AMBIGUOUS|SCOPE_UNKNOWN|CURSOR_INVALID)"}[10m]))
  / sum(rate(lb_tool_calls_total[10m])) > 0.05
```

Keys refused (act at once):

```promql
sum(increase(lb_tool_calls_total{error_type=~"LB_UPSTREAM_(AUTH|FORBIDDEN)"}[5m])) > 0
```

Calls that run out of budget, or are refused by a workspace's daily quota:

```promql
sum(increase(lb_tool_calls_total{error_type="LB_BUDGET_EXHAUSTED"}[15m])) > 5
```

Tools that use more than three quarters of their call budget in over 10% of calls:

```promql
1 - sum by (gen_ai_tool_name) (rate(lb_tool_budget_ratio_bucket{le="0.75"}[1h]))
  / sum by (gen_ai_tool_name) (rate(lb_tool_budget_ratio_count[1h])) > 0.10
```

Upstream requests in a day close to what you want to spend (set your own number):

```promql
sum(increase(lb_upstream_requests_total[1d])) > 50000
```

Telemetry being lost:

```promql
sum(increase(lb_telemetry_dropped_total[15m])) > 0
```
