# AGENTS.md

Rules for anyone changing this repository, human or coding agent. They hold unless an ADR in `docs/adr/` changes them.

## Map

| Path | What |
|---|---|
| `packages/core` | Everything domain and MCP: Live Search client, documents, tools, output contract. **Web runtime only.** |
| `apps/cli` | `livesearch-bridge`, the one published package: config, stdio, `doctor`, snippets. Bundles core. |
| `plugins/livesearch-bridge` | Claude Code plugin: `.mcp.json` and `launch.mjs` (generated), commands, skills. |
| `live/`, `spikes/` | Read-only checks against a real sandbox (`LB_LIVE_*`), run by people with access. |
| `scripts/` | Repository checks, release, evals, smoke test. |
| `site/` | The documentation site (Starlight), built from `docs/` (`docs/dev/docs-site.md`). Not in any package or image. |
| `docs/` | Roadmap, architecture, ADRs, research, threat model, guides, task files. |

## Commands

```sh
pnpm install
pnpm lint          # biome + runtime imports + SPDX + denylist + workflows + version sync
pnpm typecheck
pnpm test          # unit + in-memory MCP + stdio e2e, against the fake Live Search
pnpm build && pnpm smoke:stdio && pnpm check:package
pnpm eval:router   # free, deterministic; pnpm eval:llm is paid and manual
pnpm docs:check    # build the documentation site from docs/ and check its links
pnpm docs:tools    # regenerate docs/reference/tools.md after changing a tool
pnpm docs:admin-api && pnpm docs:reference   # the other generated pages: admin API, CLI, prompts, resources, snippets
```

## Hard rules

1. **Core is web-only** (ADR-0004). No `node:*`, `process`, `Buffer` or `require` in `packages/core/src`;
   `scripts/check-runtime-imports.ts` enforces it. Node-only code lives in `apps/`.
2. **GraphQL values are always variables** (ADR-0007). Documents are named queries made with `defineDocument`; no
   string literals, no subscriptions, no raw-GraphQL tool. The few mutations are made with `defineMutation`, listed by
   name in a test, and sent only by `applyChange` for an approved change (ADR-0021).
3. **No module-level request state.** Everything a call needs arrives in its frozen `ToolContext`. Caches shared
   across calls live in `SharedServices` and are keyed by scope.
4. **No secrets as tool arguments.** Credentials come from configuration only (on stdio also from the OS keychain entry
   the configuration names, ADR-0024); the registry refuses secret-like
   argument names. Never log or echo a key: wrap it in `Secret` and use `hint()`.
5. **stdout is the protocol.** Logs go to stderr through the logger.
6. **Every upstream string goes inside the envelope** (ADR-0008). Use `shapeResult`; never put catalog text in a
   summary, note or error message outside an `<untrusted-data>` block. The hostile tests check every tool.
7. **Outbound requests only through `outbound.ts`** and only to the fixed hosts in `livesearch/endpoints.ts` (plus the one ADR-0013 pattern for
   Commerce Optimizer: closed region list, validated tenant id), to the identity hosts of ADR-0017 (Google and GitHub's fixed hosts, the host of the configured OIDC issuer, `{team}.cloudflareaccess.com`; fixed when the configuration loads), to the client metadata hosts the operator lists for OAuth (ADR-0019, `LB_OAUTH_CLIENT_METADATA_HOSTS`), to the one OTLP endpoint of ADR-0023 (`LB_OTLP_ENDPOINT`, fixed when the configuration loads), to the monitor webhook hosts of ADR-0022 (`LB_WEBHOOK_HOSTS`, exact names fixed when the configuration loads), to the workspace URL a person gives to `doctor --remote` (ADR-0024), or a loopback test endpoint. No redirects followed; responses capped before parsing.
8. **Declared cost is a ceiling before retries** (ADR-0009, ADR-0028). A tool's `cost` is the most upstream requests one
   call makes when none is retried; tests assert it. The call budget is the hard limit, retries included. Descriptions of tools costing 5 or more say so. A write tool's cost counts the plan and the apply.
9. **Writes only through the pipeline** (ADR-0010, ADR-0020, ADR-0021). Every tool outside the opt-in `writes` group is
   read-only. A write tool is made with `defineWriteTool`: it proposes a change, a person approves the exact diff, and
   the pipeline applies it once. No tool argument, tool or command line approves a change. A mutation is never retried.
10. **No third-party references.** This is an open-source project: no names, identifiers, codes, attribute names,
    data or documents of any client, company or other private project, in code, comments, fixtures, docs or commit
    messages. Fixtures use the synthetic outdoor store in `packages/core/test/harness`. Platform facts go in
    `docs/RESEARCH.md` in our own words with public sources. `scripts/check-denylist.ts` checks against a private,
    gitignored term list (`.denylist.local`).

## Conventions

- Tools: `docs/dev/tool-conventions.md` (naming, vocabulary, descriptions, output, errors, cost).
- Tests: `docs/dev/testing.md`. Every tool needs behaviour tests against `FakeLiveSearch`, an entry in the hostile
  test, and a router eval case.
- Decisions: a change to a hard rule or a public contract (tool names, arguments, output shape, env names) needs an
  ADR (`docs/adr/0001-tasks-and-adrs.md`). Work is tracked in `docs/tasks/`.
- Commits: Conventional Commits, signed off (`git commit -s`, DCO). Add a changeset (`pnpm changeset`) for any
  change a user of the npm package would notice.
- Every source file starts with `// SPDX-License-Identifier: Apache-2.0`.
