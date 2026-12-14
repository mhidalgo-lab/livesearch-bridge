---
id: P2-15
title: Response cache
status: done
depends: [P1-06]
adr: ADR-0009
---

# P2-15: Response cache

Attribute metadata and the category tree change rarely and are read by many tools; identical searches inside one session are common.

## Acceptance

- [x] In-memory LRU in `SharedServices`, keyed by credential fingerprint, scope, group and document variables; never shared across scopes or credentials
- [x] Default TTLs: metadata and categories 10 minutes, searches 30 seconds; `LB_CACHE=off` disables it
- [x] A cache hit costs 0 requests; declared costs stay ceilings; `_meta` says when a result came from cache and how old it is
- [x] Web-runtime only (Map based), so `serve` and the Worker reuse it
- [x] Tests, docs and changeset as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
