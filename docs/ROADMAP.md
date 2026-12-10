# Roadmap

## Principles

1. **Read before write.** Every phase ships read-only value first. Writes come last, opt-in, with human approval.
2. **One core, many hosts.** Tools are written once in `packages/core` (web runtime) and hosted by stdio, a Node
   server and a Worker without change (ADR-0004).
3. **Say what was read.** A tool never claims more than the responses it received; unknowns are reported as unknown.
4. **Bounded by default.** Every call has a request budget, a time limit and an output cap (ADR-0009).
5. **Unverified until verified.** Platform behaviour we have not observed is tagged *to-verify* in RESEARCH.md and
   handled defensively in code.

## Phases

| Phase | Content | Status |
|---|---|---|
| 0 | Foundation docs, ADRs, spike checklist (`spikes/livesearch-api`) | in progress: spike needs a sandbox |
| 1 | Core + stdio MVP: 8 read-only storefront tools, prompts, resource, CLI, plugin, tests, evals, CI, release pipeline (off) | built; release pending |
| 2 | `livesearch-bridge serve` on Node/Docker for teams: SQLite storage, device tokens, encrypted credentials, pass-through mode (each user brings a key) | planned |
| 3 | Cloudflare Worker: D1, OAuth 2.1, rate limits and budgets that fit the Free plan | planned |
| 4 | Opt-in `admin` group: Commerce Services credential (JWT), facet configuration, search analytics (popular and zero-result queries), synonyms and rules **read**, environment checks | planned, after spike item 8 |
| 5 | Admin UI and team management for `serve` and the Worker | planned |
| 6 | Opt-in writes: synonyms and merchandising rules through an approval pipeline (preview, diff, human approval, audit log) | planned |
| 7 | Hardening and launch: client matrix, docs site, MCP Registry listing, 1.0 | planned |

Non-goals: feed ingestion or catalog export (ADR-0012), storefront rendering, analytics beyond what the services
expose, and any tool that runs arbitrary GraphQL (ADR-0007).

## Packages to come

Named here so the core is designed for them; not created until their phase: `packages/auth`, `packages/storage`,
`packages/storage-sqlite`, `packages/http-app` (Hono), `packages/admin-ui`, `apps/worker`, `docker/`, `site/`, `e2e/`.

## Decision log

| Date | Decision | Where |
|---|---|---|
| 2026-12-10 | Storefront APIs first; admin API later as an opt-in group | ADR-0006 |
| 2026-12-10 | Read-only v1; writes as an opt-in later phase | ADR-0010 |
| 2026-12-10 | Feed ingestion is a non-goal | ADR-0012 |
| 2026-12-10 | Names: `livesearch-bridge`, `LB_`/`lb_`, `io.github.mhidalgo-lab/livesearch-bridge` | ADR-0002 |
