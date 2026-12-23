# ADR-0023: Telemetry over OTLP

- Status: Accepted (2026-12-23)
- Date: 2026-12-23

## Context

An operator wants to alert on error rate and on budget use without reading logs. The bridge runs as a local process, as
`serve` and as a Worker, and what it handles (search phrases, SKUs, catalog text, keys, who asked) must not leave it
because somebody turned monitoring on. Hard rule 7 allows requests only to fixed hosts.

## Decision

- **Off by default.** `LB_OTLP_ENDPOINT` turns it on; `LB_OTLP_HEADERS` carries authorization and is a `Secret`. The
  standard `OTEL_*` variables are not read: a variable set for another program must not start sending data.
- **One endpoint, fixed when configuration loads** (amends hard rule 7). `https`, or `http` on loopback; no credentials,
  query or fragment. Requests go through `noRedirects`, the response body is discarded unread.
- **OTLP/HTTP with JSON, built in.** Traces, metrics and logs; no new dependency; web runtime only, so the three hosts
  share it. Metrics use delta temporality: a Worker isolate lives too shortly, and in too many copies, for cumulative
  totals.
- **A closed interface.** Core records through `Telemetry`, whose records hold names from closed lists, numbers and
  times. There is no message and no free attribute. Attribute keys are a fixed list that tests check.
- **No names of the deployment.** Scope and workspace names are chosen by the operator and may name a brand or a
  customer, so they are not sent. Nor are environment ids, URLs, users, tokens, addresses or argument names.
- **No `traceparent`.** An incoming one is ignored (a caller could tie our spans to traces of its choosing), and none is
  sent to Adobe. Every tool call starts its own trace.
- **Never in the way.** Recording is synchronous and cannot throw. Sending happens after the result: a bounded queue
  with a drop counter, batches, a 5 s timeout, no retry, one warning a minute. `stdio` and `serve` flush at shutdown for
  at most 3 s. The Worker sends from `ctx.waitUntil` once the response body is done, without timers that outlive the
  request.
- **Outside the call budget.** An export is not an upstream request of the call. On a Worker it is a subrequest of the
  invocation: at most three (one per signal), which the Free preset leaves room for.

## Consequences

- Telemetry is best effort. What the collector does not take is lost; spans and log records lost are counted in
  `lb.telemetry.dropped`, lost metric points are not.
- A collector that only takes protobuf or gRPC needs an OpenTelemetry Collector in front.
- Cumulative backends (Prometheus) need the collector's delta-to-cumulative processor.
- Refusals before a tool runs (authentication, rate limit of the HTTP request, unknown tool) are not recorded; the
  access log and the audit log hold them.
