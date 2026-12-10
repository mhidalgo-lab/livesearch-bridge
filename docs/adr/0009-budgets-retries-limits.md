# ADR-0009: Budgets, retries and limits

- Status: accepted
- Date: 2026-12-10

## Context

A model can loop; one tool can fan out; the upstream has rate limits we do not control.

## Decision

- Each tool declares `cost`, the most upstream requests one call can make; tests assert it. Each call gets a budget
  (`LB_CALL_BUDGET`, default 20, hard maximum 100); tools whose cost exceeds it are not offered.
- Retries: only on 429, 502, 503, 504 and network errors; at most 3 attempts; full jitter; `Retry-After` honoured up
  to 10 s, longer means give up with `LB_UPSTREAM_RATE_LIMITED`.
- Per-credential concurrency limit (`LB_CONCURRENCY`, default 5). Request timeout 20 s. Response cap 4 MiB before
  parsing. Rows: default 20, maximum 100 per call.
- Attribute metadata is cached per scope for 10 minutes.

## Consequences

Defaults are conservative; all are configurable within hard limits.
