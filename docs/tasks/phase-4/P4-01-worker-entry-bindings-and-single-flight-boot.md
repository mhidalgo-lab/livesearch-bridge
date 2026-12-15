---
id: P4-01
title: Worker entry, bindings and single-flight boot
status: done
depends: [P3-16]
adr: ADR-0004
---

# P4-01: Worker entry, bindings and single-flight boot

`apps/worker`: the same HTTP app on Cloudflare Workers.

## Acceptance

- [x] Bindings for D1 and secrets; boot once per isolate with failure backoff (the rate limiting bindings and the Durable Object arrive with P4-04, which replaces `apps/worker/src/limiters.ts`)
- [x] No Node compatibility flag needed by core (`pnpm build` and the Miniflare tests run without `nodejs_compat`)
- [x] Tests, docs and changeset (no changeset: the npm package's behaviour is unchanged) as `docs/dev/` requires; THREAT_MODEL.md updated if the change adds risk
