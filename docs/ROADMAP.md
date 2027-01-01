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

| Phase | Theme | What you can do afterwards | Release | Status |
|---|---|---|---|---|
| 0 | Foundation | Docs, ADRs, storefront spike, schema snapshot, admin spike (P0-04) | — | done |
| 1 | Core + stdio MVP | `npx livesearch-bridge` with 8 read-only storefront tools, prompts, resource, CLI, plugin, evals, CI | 0.1 | released (0.1.0) |
| 2 | Storefront breadth and agent quality | Categories by name, suggestions, configurable selections, search quality checks, listing scans, facet diagnosis, customer-group comparison, storefront links, cache, completion; Commerce Optimizer and recommendations spikes | 0.2 | released (0.2.0) |
| 3 | Team server (`serve`) | Node/Docker server with SQLite, sealed keys, workspaces and grants, device tokens, rate limits, audit log, admin API and CLI, pass-through mode | 0.3 | released (0.3.0) |
| 4 | Cloudflare Worker | The same server on Workers and D1 within Free-plan limits, setup script, scheduled jobs, migration from `serve` | 0.4 | released (0.4.0) |
| 5 | Identity and admin panel | Google, GitHub, Cloudflare Access or OIDC sign-in; manage scopes, workspaces, grants and tokens in the browser; usage and audit views; members bring their own key | 0.5 | released (0.5.0) |
| 6 | OAuth 2.1 for MCP clients | claude.ai web, Claude mobile and IDE clients connect with OAuth; per-device sessions | 0.6 | released (0.6.0); real-client check open (P6-08) |
| 7 | Admin read group (opt-in) | Synonyms, merchandising rules, "why is this SKU pinned or hidden", facet configuration, search performance (catalog sync status is not on the admin API: dropped) | 0.7 | released (0.7.0) |
| 8 | Opt-in writes | Synonym and rule changes with preview, diff, human approval, audit and undo | 0.8 | released (0.8.0) |
| 9 | Power features | MCP Tasks, MCP Apps charts, scheduled search quality monitors, telemetry, keychain, import/export, quotas, schema drift watch | 0.9 | released (0.9.0) |
| 10 | Hardening and launch | Final threat-model review, independent review, benchmarks, docs site, support policy, MCP Registry | **1.0** | released (0.10.0); 1.0 waits for P10-02 and P6-08 |

```mermaid
flowchart LR
  P1[1 Core + stdio] --> P2[2 Storefront breadth]
  P2 --> P3[3 serve]
  P3 --> P4[4 Worker]
  P3 --> P5[5 Identity + panel]
  P5 --> P6[6 OAuth]
  P2 --> P7[7 Admin read]
  P04[P0-04 admin spike] --> P7
  P7 --> P8[8 Writes]
  P5 -. approval page .-> P8
  P2 --> P9[9 Power features]
  P3 --> P9
  P8 --> P10[10 Hardening + 1.0]
  P9 --> P10
  P6 --> P10
```

**Parallelism.** Phase 7 needs only phase 2 and the admin spike, so it runs beside phases 3 to 6 (decided
2026-12-14, pending decision 1). Phase 8 works on stdio with client elicitation; its approval page for clients without elicitation needs
phase 5. Phase 9 items depend on different phases and can land as their dependency does.

**Every phase ends the same way:** consistency pass, hostile coverage for every new tool, router and LLM evals, live
verification on the sandbox, RESEARCH.md tags updated, LESSONS-LEARNED.md updated, a release.

Tasks for every phase are in [tasks/README.md](tasks/README.md); owner decisions in
[pending-decisions/phase-2-plus.md](pending-decisions/phase-2-plus.md).

Non-goals: feed ingestion or catalog export (ADR-0012), storefront rendering, analytics beyond what the services
expose, and any tool that runs arbitrary GraphQL (ADR-0007).

## Decision log

| Date | Decision | Where |
|---|---|---|
| 2026-12-10 | Storefront APIs first; admin API later as an opt-in group | ADR-0006 |
| 2026-12-10 | Read-only v1; writes as an opt-in later phase | ADR-0010 |
| 2026-12-10 | Feed ingestion is a non-goal | ADR-0012 |
| 2026-12-10 | Names: `livesearch-bridge`, `LB_`/`lb_`, `io.github.mhidalgo-lab/livesearch-bridge` | ADR-0002 |
| 2026-12-12 | Phases re-planned (2 to 10): storefront breadth first; identity and OAuth split; admin read is now phase 7 and writes phase 8 (ADR-0006 and ADR-0010 say 4 and 6) | this file, tasks/ |
| 2026-12-14 | 0.2.0 released (phase 2: 13 tools, response cache, prompts and resources, Commerce Optimizer views); the sandbox suite run remains open in P2-18 | P2-18, apps/cli/CHANGELOG.md |
| 2026-12-14 | ADR-0013 accepted: Commerce Optimizer is a third scope API kind, built in phase 2 (P2-11); `get_recommendations` waits for a sandbox check | ADR-0013, pending-decisions/phase-2-plus.md #8 |
| 2026-12-14 | Seven phase 2–10 decisions taken: admin read in parallel, spikes before Commerce Optimizer and recommendations, monitors with webhook (ADR needed), full panel, cache on, writes for synonyms then rules | pending-decisions/phase-2-plus.md |
| 2026-12-14 | Phase 3 built: `serve`, admin API and CLI, pass-through, Docker image, isolation tests, security inventories, self-hosting guide with commands checked in CI. 0.3.0 release and sandbox verification pending | tasks/phase-3, docs/security/, docs/guide/self-hosting.md |
| 2026-12-15 | Phase 4 built and verified on a staging Worker (Free account): `cf:setup`, bootstrap closing, export and import, scheduled run, both limiters, D1's 50-query limit confirmed. Workerd CPU is about 3 times the Node benchmark and above Free's 10 ms at the median, so Free is for trying it out; after a trimmed MCP build, Free's call-budget ceiling is 8 (two composites hidden there). 0.4.0 release pending | tasks/phase-4, ADR-0016, docs/guide/cloudflare.md |
| 2026-12-16 | 0.4.0 released (phase 4: Cloudflare Worker host on D1, `cf:setup`, scheduled jobs, `admin export`/`import`): npm, GitHub Release, MCP Registry and the GHCR image | P4-10, apps/cli/CHANGELOG.md |
| 2026-12-16 | Phase 5 built: sign-in (Google, GitHub, Cloudflare Access, OIDC on `jose`), sessions with CSRF and re-authentication, the server-rendered panel (loaded on first use), audit and usage views, Connect page, members' personal scopes; Playwright and a weekly ZAP baseline. Owner decisions: provider settings from configuration only, opt-in admin-token sign-in, personal scopes rather than key overrides. Two security reviews and two code reviews; findings fixed before merge | ADR-0017, ADR-0018, tasks/phase-5 |
| 2026-12-17 | 0.5.0 released (phase 5: sign-in, sessions, the admin panel, members' personal scopes) | P5-09, apps/cli/CHANGELOG.md |
| 2026-12-17 | Phase 6 built: an OAuth 2.1 authorization server for MCP clients (PKCE, per-workspace resource metadata, client metadata documents from an operator host list, DCR behind an owner switch with per-client approval, opaque tokens with rotation and reuse detection, consent and connected apps, abuse limits on both hosts). Owner decisions: CIMD host allow-list (amends hard rule 7), OAuth opt-in, 1 h / 30 d / 90 d lifetimes, 10 connections per user, DCR approval, private-address refusal on Node | ADR-0019, tasks/phase-6 |
| 2026-12-17 | 0.6.0 released: npm, GitHub Release, MCP Registry and the GHCR image. Real clients (claude.ai web, Claude mobile, Desktop, Code, IDEs) still to be checked against a deployment | P6-08, P6-09, apps/cli/CHANGELOG.md |
| 2026-12-17 | Shipped dependency updates (runtime, bundled, base image) open the version PR without a hand-written changeset | P10-09, docs/dev/releasing.md |
| 2026-12-20 | Admin spike done: the admin GraphQL is reached with the Services Connector key pair (a JWT signed per request). The pair can write and reaches every data space of its project, so the admin read tier must enforce read-only and pin the environment itself; sync status is not on this surface | P0-04, spikes/livesearch-admin/RESULTS.md |
| 2026-12-20 | ADR-0020 accepted: the admin read tier uses the store's existing Services Connector key pair (no separate project), with read-only and the environment pinned by the bridge; stdio and stored workspaces of the team server only (owner-only, never pass-through or personal scopes); our own minimal JWT claims (`iat`, `exp`); revenue in search analytics reported as the service gives it | ADR-0020, tasks/phase-7 |
| 2026-12-21 | P7-08 dropped: catalog sync status is not on the admin GraphQL, so there is no tool (the task is closed as done by deciding) | tasks/phase-7/P7-08, RESEARCH.md "Admin API" |
| 2026-12-21 | Phase 7 built: `list_synonyms`, `list_merchandising_rules`, `get_merchandising_rule`, `explain_query_rules`, `get_facet_config`, `get_search_performance`; admin data in `diagnose_product_visibility` and `diagnose_facet`; four merchandising prompts; plugin settings and `/ls-merch`; guide. The `tools/list` budget is split into a default budget and an admin budget, so adding the group does not eat the default one. 0.7.0 release and live verification pending | tasks/phase-7, docs/guide/admin-tools.md |
| 2026-12-22 | ADR-0021 accepted: writes use the store's existing key pair; the requester approves, or a second person where an owner asks for it; client elicitation and a panel page both count as approval; search and category rules are covered, category rules with one approval and a "live at once" warning. A write probe on a testing data space showed that the service replaces whole lists without a version check, which shaped the pipeline | ADR-0021, RESEARCH.md "Admin API" |
| 2026-12-23 | Phase 9 built: search quality monitors with a signed webhook to hosts the operator lists (ADR-0022); telemetry to one OTLP endpoint, off by default (ADR-0023); the tool list without credentials and keys from the OS keychain (ADR-0024); long read tools as MCP tasks and a result view for MCP Apps (ADR-0025); per-grant quotas, usage per person, and scopes moved in an encrypted bundle (ADR-0026); `doctor --remote` and a weekly schema drift check. No new runtime dependency | tasks/phase-9, ADR-0022 to ADR-0026 |
| 2026-12-24 | Phase 10 built: property-based tests of every parser and a final threat-model pass, published benchmarks, the documentation site, the versioning, support and deprecation policy with a contract test, supply-chain hardening, a generated MCP Registry entry. Owner decisions: ship it as 0.10.0; 1.0.0 waits for a security review by an outside person (P10-02) and the real-client checks (P6-08); support periods of 6 and 3 months; the site on GitHub Pages; Scorecard results public; a ruleset for `main` (pull request and CI required, no reviewer) | ADR-0027, tasks/phase-10 |
| 2026-12-24 | 0.10.0 released (phase 10): npm, GitHub Release, MCP Registry and the GHCR image. The documentation site is live and the ruleset for `main` is applied. macOS and Windows run in CI on `main`, weekly and by hand, not on pull requests | P10-06, apps/cli/CHANGELOG.md |
| 2027-01-01 | After a source review: incomplete answers are reported as unknown, declared cost does not count retries, monitor notifications are stored until delivered and lost coverage is reported, resource reads are audited. Real clients and the outside review stay open | P10-10, P10-11, ADR-0028, ADR-0029 |
