---
id: P9-04
title: Self-monitoring with OpenTelemetry
status: done
depends: [P3-16]
adr: ADR-0023
---

# P9-04: Self-monitoring with OpenTelemetry

Opt-in traces, metrics and logs for each tool call and upstream request.

## Acceptance

- [x] No catalog text and no keys in telemetry
- [x] Recipes for alerting on error rate and budget use
- [x] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
