# Testing

| Layer | Where | Runs in |
|---|---|---|
| Unit: documents, scope, client, output, paging | `packages/core/test/*.test.ts` | `pnpm test` |
| Tools over in-memory MCP | `packages/core/test/tools.test.ts`, `catalogue.test.ts`, `hostile.test.ts` | `pnpm test` |
| CLI: config, snippets, stdio e2e (child process) | `apps/cli/test` | `pnpm test` |
| Team server: storage contract (SQLite), auth (sealing, tokens, access resolver) | `packages/storage*/test`, `packages/auth/test` | `pnpm test` |
| Team server over the real app: SQLite `:memory:`, the fake behind a loopback fetch, the SDK client, a controllable clock | `packages/http-app/test/{basics,mcp,passthrough,ratelimit}.test.ts` (harness in `harness.ts`) | `pnpm test` |
| Isolation matrix (P3-14): users x workspaces x grants over every tool path and every admin route | `packages/http-app/test/isolation*.test.ts` | `pnpm test` |
| Admin API and CLI against a real database file; `serve` as a child process | `apps/cli/test/admin*.test.ts`, `serve.e2e.test.ts` | `pnpm test` |
| Storage contract on D1: the same suite against Miniflare's D1, plus driver limits and one-query access | `packages/storage-d1/test` | `pnpm test` |
| Bootstrap route (secret, 409, throttle, atomicity) | `packages/http-app/test/bootstrap.test.ts` | `pnpm test` |
| Worker: config and plan presets, boot (single flight, backoff, unknown key ids) in Node over a Miniflare D1 | `apps/worker/test/{config,boot}.test.ts` | `pnpm test` |
| Worker limiters with fake bindings, token-bucket arithmetic, and the Durable Object class over a real SQLite (`node:sqlite`, with `cloudflare:workers` aliased to a stand-in) | `apps/worker/test/{limiters,rate-limiter-do}.test.ts` | `pnpm test` |
| Worker rate limiting through the bundle in Miniflare: Rate Limiting bindings and the SQLite Durable Object (429 and `Retry-After`, exact and atomic accounting, failure throttle, a valid token never throttled) | `apps/worker/test/ratelimit.e2e.test.ts` | `pnpm build && pnpm test` |
| Limiter latency on a deployed Worker (binding vs Durable Object; manual, P4-10) | `scripts/worker-limiter-latency.ts` | see Worker tests |
| Worker bundle in Miniflare (workerd, no `nodejs_compat`), D1, upstream routed to the fake: health, boot failures, bootstrap, admin API, MCP | `apps/worker/test/worker.e2e.test.ts` | `pnpm test` |
| Repository scripts | `scripts/test` | `pnpm test` |
| Commands of the self-hosting guide, run against the built CLI | `scripts/check-self-hosting.ts` | `pnpm build && pnpm check:self-hosting` (CI `check` job) |
| Built CLI against the fake on loopback | `scripts/smoke-stdio.ts` | `pnpm build && pnpm smoke:stdio` |
| Packed tarball installs and runs | `scripts/check-package.ts` | `pnpm check:package` |
| Live sandbox, read-only | `live/*.live.test.ts` | `pnpm test:live` (manual) |

## The fake

`packages/core/test/harness/fake-livesearch.ts` answers the documents by operation name over a synthetic outdoor-gear
catalog (`catalog.ts`): tents, a Search-only sleeping bag, a configurable rain jacket, a stove visible only to
customer group 2, a product not visible individually, one without view data, one out of stock. Options inject
failures (`status`, `failFirst`, `retryAfter`) and hostile text (`poison`). It records every request, so tests can
assert which operations ran.

Keep fixtures synthetic: no real store names, codes, attributes or products.

## Worker tests

The Worker suites run from the repository's Vitest with Miniflare used directly (`new Miniflare(convertV4MiniflareOptions({...}))`;
Miniflare 5 takes the new `workers: [...]` options natively, the converter keeps the single-worker form). We do not use
`@cloudflare/vitest-pool-workers`, which needs another Vitest major. `apps/worker/test/harness.ts` builds the real bundle
with the same `wrangler deploy --dry-run` as `pnpm build` (into a scratch directory, about two seconds), starts it with
a D1 database, no compatibility flags, and an `outboundService` that hands every upstream request to `FakeLiveSearch`.
The MCP SDK client talks to it through `mf.dispatchFetch`. The D1 contract run gives each test its own D1 binding of one
Miniflare instance, so tests stay isolated without a restart per test.

The bundle imports the workspace packages through their `dist` output, so run `pnpm build` before the Worker end-to-end
suites. The harness declares the four Rate Limiting namespaces of `wrangler.jsonc` and the SQLite Durable Object
(`StartOptions.rateLimits` lowers a limit so a test reaches it quickly). Miniflare cannot move time, so the Durable
Object's alarm is tested in Node (`rate-limiter-do.test.ts`, fake timers over a real SQLite), and the Rate Limiting
binding's regional behaviour is not testable locally at all: only the count per period is.

To measure the limiter on a deployed Worker (P4-10): deploy with `LB_RATE_LIMITER=binding`, mint an `mcp` device token,
then run `LB_TOKEN=<token> node scripts/worker-limiter-latency.ts --url https://<worker> --label binding`; redeploy
with `LB_RATE_LIMITER=durable-object` and run it again with `--label durable-object`. It times `/healthz` (no limiter)
against `tools/list` (one limiter check) and prints p50 and p95 and their difference. Keep the token out of shell history.

## Isolation matrix

`packages/http-app/test/isolation.test.ts` and `isolation-admin.test.ts` are generated, not listed. The world
(`isolation-world.ts`) has seven users (owner, admin, two members, a disabled user, a revoked token, an expired token),
four workspaces (two stored on different credentials, one pass-through that even has a stored scope attached, one
disabled) and five grant shapes (none, full, narrowed scopes, tools, budget). The expected answer for each cell is
computed from the shapes, by hand, not by calling the access resolver. Per cell the tests check the HTTP status,
`tools/list`, what `whoami` reveals, that a scope outside the grant is refused with the text of a scope that does not
exist, which upstream keys were sent, and that nothing leaks a key. The admin test takes the endpoint list from the route
table (`adminOpenApi()`) and the routes the app registers; an endpoint without an entry in `SAMPLES` (routes with their own credential, today only `POST /bootstrap`, are listed apart and have their own tests),, or an access rule
the matrix does not understand, fails the test until it is covered. When you add a tool, give it an argument sample in
`TOOL_ARGS`; when you add an admin route, add its sample. Tests that expose a real bug stay, marked `it.fails` with a
`// BUG:` comment, until the fix lands.

Use `makeHarness({ admin: true, cache: true })` for the full app with the admin API mounted and the response cache on.
Generate tokens at runtime (`generateToken`); never put a token-like literal in a test, since the secret scanner flags it.

## The self-hosting guide

`scripts/check-self-hosting.ts` extracts the fenced blocks marked `sh ci` from `docs/guide/self-hosting.md`, joins them
into one shell script, and runs it with a scratch state directory, a free port and the built CLI as
`livesearch-bridge`: master key, `admin init`, a credential from stdin, `serve` in the background and `/healthz`,
`/readyz`, a `VACUUM INTO` backup, a restore test, and master-key rotation with `rotate-keys`. It also parses the YAML
blocks, and fails if the checked blocks stop covering a required step or if the server log contains a master key. A
block that must not run in CI (systemd, Docker, nginx) uses plain `sh` or another language. `scripts/test/self-hosting.test.ts`
tests the extraction.

## Hostile text

`hostile.test.ts` poisons every product string with a canary and a forged envelope marker, calls every tool, and
asserts that the canary only appears inside envelope blocks and that the forged marker was neutralised. A new tool
must be added to its list.

## Live suite

Needs a sandbox data space you may read:

```sh
LB_LIVE_ENVIRONMENT_ID=… LB_LIVE_API_KEY=… [LB_LIVE_ENVIRONMENT=sandbox] [LB_LIVE_STORE_VIEW_CODE=…] [LB_LIVE_SKU=…] pnpm test:live
```

It uses `live/readonly-fetch.ts`, which only allows POSTed queries to the fixed Live Search hosts. Assertions are
about shape; nothing a store returns is printed. Against a client's sandbox, run it only locally. `live.yml` (manual)
is for a dedicated demo sandbox and stays unconfigured until one exists.
