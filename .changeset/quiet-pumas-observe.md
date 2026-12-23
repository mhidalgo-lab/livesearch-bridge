---
"livesearch-bridge": minor
---

Opt-in OpenTelemetry: set `LB_OTLP_ENDPOINT` (and `LB_OTLP_HEADERS` for authorization) to send traces, metrics and logs
of tool calls and upstream requests over OTLP/HTTP, from stdio, `serve` and the Worker. Off by default; the standard
`OTEL_*` variables are not read, and no arguments, catalog text, keys or names of your deployment are sent. See
`docs/guide/telemetry.md`.
