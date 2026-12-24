# Testing

| Layer | Where | Runs in |
|---|---|---|
| Unit: documents, scope, client, output, paging | `packages/core/test/*.test.ts` | `pnpm test` |
| Tools over in-memory MCP | `packages/core/test/tools.test.ts`, `catalogue.test.ts`, `hostile.test.ts` | `pnpm test` |
| Public contract (ADR-0027): this build against `apps/cli/test/fixtures/contract.json`; `pnpm contract:update` records additions | `apps/cli/test/contract` | `pnpm test` |
| Released migrations: checksums, and a released database ends with today's schema | `packages/storage-sqlite/test/released-migrations.test.ts` | `pnpm test` |
| CLI: config, snippets, stdio e2e (child process) | `apps/cli/test` | `pnpm test` |
| Team server: storage contract (SQLite), auth (sealing, tokens, access resolver) | `packages/storage*/test`, `packages/auth/test` | `pnpm test` |
| Team server over the real app: SQLite `:memory:`, the fake behind a loopback fetch, the SDK client, a controllable clock | `packages/http-app/test/{basics,mcp,passthrough,ratelimit}.test.ts` (harness in `harness.ts`) | `pnpm test` |
| Isolation matrix (P3-14): users x workspaces x grants over every tool path and every admin route | `packages/http-app/test/isolation*.test.ts` | `pnpm test` |
| Admin API and CLI against a real database file; `serve` as a child process | `apps/cli/test/admin*.test.ts`, `serve.e2e.test.ts` | `pnpm test` |
| Storage contract on D1: the same suite against Miniflare's D1, plus driver limits and one-query access | `packages/storage-d1/test` | `pnpm test` |
| Bootstrap route (secret, 409, throttle, atomicity) | `packages/http-app/test/bootstrap.test.ts` | `pnpm test` |
| Worker: config and plan presets, boot (single flight, backoff, timeout, unknown key ids) in Node over a Miniflare D1 | `apps/worker/test/{config,boot}.test.ts` | `pnpm test` |
| Worker limiters with fake bindings, token-bucket arithmetic, and the Durable Object class over a real SQLite (`node:sqlite`, with `cloudflare:workers` aliased to a stand-in) | `apps/worker/test/{limiters,rate-limiter-do}.test.ts` | `pnpm test` |
| Worker rate limiting through the bundle in Miniflare: Rate Limiting bindings and the SQLite Durable Object (429 and `Retry-After`, exact and atomic accounting, failure throttle, a valid token never throttled) | `apps/worker/test/ratelimit.e2e.test.ts` | `pnpm build && pnpm test` |
| Limiter latency on a deployed Worker (binding vs Durable Object; manual, P4-10) | `scripts/worker-limiter-latency.ts` | see Worker tests |
| Worker bundle in Miniflare (workerd, no `nodejs_compat`), D1, upstream routed to the fake: health, boot failures, bootstrap, admin API, MCP | `apps/worker/test/worker.e2e.test.ts` | `pnpm test` |
| The isolation matrix, the admin API matrix and the pass-through cases (P3-14) against the same Worker bundle, every case | `apps/worker/test/{isolation,isolation-admin,passthrough}.worker.test.ts` | `pnpm test` |
| Scheduled jobs (audit purge, master-key re-seal) triggered through the platform's scheduled event | `apps/worker/test/scheduled.test.ts`; the retry of a failed boot in `scheduled-retry.test.ts`; the purge budget in `packages/http-app/test/jobs.test.ts` | `pnpm test` |
| Per-request ceiling, tools hidden by the budget, D1 queries of one request (counted) | `packages/http-app/test/budget.test.ts`, `apps/worker/test/plan.test.ts` (presets, the arithmetic of ADR-0016, a counting D1 binding), `apps/cli/test/config.test.ts` | `pnpm test` |
| CPU per tool call and cold start against a baseline | `scripts/bench-cpu.ts`, rule in `scripts/bench/compare.ts` (unit tests in `scripts/test/bench.test.ts`) | `pnpm build && pnpm bench:cpu` (CI `check` job, Node 24) |
| Published latency, memory, throughput and cost of stdio, `serve` and the Worker | `scripts/bench-hosts.ts` | `pnpm bench:hosts` (manual, on a quiet machine) |
| Property-based tests of every parser of outside input ([Fuzzing](#fuzzing)) | `fuzz*.test.ts` in `packages/{core,auth,http-app}/test` and `apps/{cli,worker}/test` | `pnpm test`; alone: `pnpm test:fuzz` |
| Repository scripts; the generated reference pages are current (`pnpm docs:tools`, `docs:admin-api`, `docs:reference`) | `scripts/test` | `pnpm test` |
| Commands of the self-hosting guide, run against the built CLI | `scripts/check-self-hosting.ts` | `pnpm build && pnpm check:self-hosting` (CI `check` job) |
| Documentation site: broken links and anchors, nothing loaded from another origin | `scripts/docs-site`, rules in `scripts/test/docs-site.test.ts` | `pnpm docs:check` (*Docs site* workflow) |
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
with the same `wrangler deploy --dry-run` as `pnpm build` (into a scratch directory, about two seconds; the workspace
packages are bundled from source through the `alias` block of `wrangler.jsonc`, so no `pnpm build` has to run first), starts it with
a D1 database, no compatibility flags, and an `outboundService` that hands every upstream request to `FakeLiveSearch`.
The MCP SDK client talks to it through `mf.dispatchFetch`. The D1 contract run gives each test its own D1 binding of one
Miniflare instance, so tests stay isolated without a restart per test.

### Running a suite against the Worker (P4-06)

A suite that should hold on every host is written against a `Target` (`packages/http-app/test/common.ts`): `make(options)`
gives a server with an empty database, upstream requests routed to the fake, and the parts a suite touches (`storage`,
`ring`, `fake`, `upstreamKeys`, `logLines`, `request`, `connect`, `addUser`, `addWorkspace`). The matrix files
(`isolation-matrix.ts`, `isolation-admin-matrix.ts`, `passthrough-suite.ts`) export `define...(target)`; the `*.test.ts` file next to
them calls it with `nodeTarget` (SQLite in memory, the app called directly), and `apps/worker/test/*.worker.test.ts` calls the
same function with `workerTarget()`. The cases are generated inside the function, so both hosts get the whole matrix.

`workerTarget()` (`apps/worker/test/target.ts`) keeps a small pool of Miniflare instances per configuration (cache on or off,
bootstrap secret, call budget) and leases one to a world at a time. `make` wipes every table except the migration record
and the test seeds the same world through the Node-side `Storage` over the instance's own D1 database, so starting a
world costs a wipe and some inserts, not a workerd restart. A test that needs a second world while one is in use gets a
second instance; `close()` returns the lease, and `dispose()` (in `afterAll`) stops the instances. Requests carry a
distinct `CF-Connecting-IP` each, since the failure throttle keys on the address and the matrix sends thousands of
refusals; the throttle and rate limiters have their own tests. What cannot run in a Worker (reading the route table of the
app, advancing a clock, replacing a storage method) stays in the Node-only files (`basics`, `mcp`, `hardening*`,
`ratelimit`); the route table is covered on the Worker by the matrix calling every documented operation.

Time: the in-process matrix takes about ten seconds in all; the Worker project (all seven files, run in parallel) takes about 100 seconds of wall time on a
laptop with the three files running in parallel (most of it the 141-cell access matrix, whose cells each make several MCP
round trips through workerd). If it grows, split `define...` into more files rather than sampling cells.

The bundle is built from source (the `alias` block of `wrangler.jsonc`), so no `pnpm build` is needed first. The harness declares the four Rate Limiting namespaces of `wrangler.jsonc` and the SQLite Durable Object
(`StartOptions.rateLimits` lowers a limit so a test reaches it quickly). Miniflare cannot move time, so the Durable
Object's alarm is tested in Node (`rate-limiter-do.test.ts`, fake timers over a real SQLite), and the Rate Limiting
binding's regional behaviour is not testable locally at all: only the count per period is.

To measure the limiter on a deployed Worker (P4-10): deploy with `LB_RATE_LIMITER=binding`, mint an `mcp` device token,
then run `LB_TOKEN=<token> node scripts/worker-limiter-latency.ts --url https://<worker> --label binding`; redeploy
with `LB_RATE_LIMITER=durable-object` and run it again with `--label durable-object`. It times `/healthz` (no limiter)
against `tools/list` (one limiter check) and prints p50 and p95 and their difference. Keep the token out of shell history.
The printed difference is not the limiter's cost on its own: `tools/list` also authenticates and reads D1, which `/healthz`
does not, so on the platform it is mostly D1 round trips. Compare the `tools/list` figures of the two labels with each
other (the first staging run: binding 516 ms, Durable Object 671 ms at the median; ADR-0016). Switch modes with
`wrangler deploy --config apps/worker/wrangler.local.jsonc --keep-vars --var LB_RATE_LIMITER:durable-object`.
For CPU on a deployed Worker, use `wrangler tail <worker> --format json` (`cpuTime`, whole milliseconds) or the
`workersInvocationsAdaptive` quantiles of the GraphQL analytics (microseconds): the Node benchmark below is about a third
of the platform's figure.

## CPU benchmark

`pnpm bench:cpu` (needs `pnpm build` first; `--update` rewrites `scripts/bench/baseline.json`, `--runs N` sets the rounds)
measures three things and compares them with the committed baseline. The CPU part is **Node, not workerd**: the whole
app (bearer authentication, access, the MCP handler, the tool, the audit write) runs in process against the fake Live
Search and in-memory SQLite, and `process.cpuUsage()` is read around each HTTP request after a warm-up. That is a
regression meter and a rough guide against the Free plan's 10 ms, not a prediction: V8 is the same engine but not the
same runtime, the figure includes the fake's own work and SQLite instead of D1 round trips, and workerd's accounting
cannot be reproduced locally. Cold start and bundle size are measured on the real bundle: the script builds it with
`wrangler deploy --dry-run` (as the Worker tests do), starts it in Miniflare (workerd) five times on an empty D1
database and five times on a migrated one, and times the first request (wall clock, so it includes Miniflare's own
overhead); the bundle is measured raw and gzipped (the platform allows 64 MiB uncompressed).

The output lists every tool's median CPU and its share of Free's 10 ms. CI runners are noisy and differ in speed, so
the rule (`scripts/bench/compare.ts`) is built to flag only clear regressions: every figure is a median of several
rounds; CPU and cold-start figures are scaled by a calibration workload (hashing and JSON) measured in the same run;
and the margins are wide: a tool fails above `1.75 x baseline x scale + 4 ms` and only if it is over the limit in three measurements in a row (it is measured again twice), a cold start above
`2 x baseline x scale + 400 ms`, the compressed bundle above `1.2 x baseline + 20 KiB`. A case missing from the
baseline is reported, not failed. Update the baseline in the same change that deliberately makes something more
expensive, and say why in the commit.

## Host benchmark

`pnpm bench:hosts` builds, measures the three hosts and rewrites `scripts/bench/hosts.json` and the generated part of
`docs/guide/benchmarks.md` (a few minutes; `node --conditions=source scripts/bench-hosts.ts --quick` only checks that
it works and writes nothing). It is not a gate and does not run in CI: run it on a quiet machine before a release that
changes the request path. `scripts/test/hosts-report.test.ts` fails when the page does not match the figures or a tool's
declared cost changed; `node --conditions=source scripts/bench-hosts.ts --render` then renders the page again from the
committed figures, without measuring.

## Isolation matrix

`packages/http-app/test/isolation-matrix.ts` and `isolation-admin-matrix.ts` (run by `isolation.test.ts` and `isolation-admin.test.ts`, and by the Worker) are generated, not listed. The world
(`isolation-world.ts`) has seven users (owner, admin, two members, a disabled user, a revoked token, an expired token),
four workspaces (two stored on different credentials, one pass-through that even has a stored scope attached, one
disabled) and five grant shapes (none, full, narrowed scopes, tools, budget). The expected answer for each cell is
computed from the shapes, by hand, not by calling the access resolver. Per cell the tests check the HTTP status,
`tools/list`, what `whoami` reveals, that a scope outside the grant is refused with the text of a scope that does not
exist, which upstream keys were sent, and that nothing leaks a key. The admin test takes the endpoint list from the route
table (`adminOpenApi()`) and the routes the app registers; an endpoint without an entry in `SAMPLES` (routes with their own credential, today only `POST /bootstrap`, are listed apart and have their own tests), or an access rule
the matrix does not understand, fails the test until it is covered. When you add a tool, give it an argument sample in
`TOOL_ARGS`; when you add an admin route, add its sample. Tests that expose a real bug stay, marked `it.fails` with a
`// BUG:` comment, until the fix lands.

Use `nodeTarget.make({ cache: true })` (or `makeHarness({ admin: true, cache: true })`) for the full app with the admin API mounted and the response cache on.
Generate tokens at runtime (`generateToken`); never put a token-like literal in a test, since the secret scanner flags it.

## Browser E2E and the ZAP baseline (P5-08)

The panel is tested in a real browser, outside `pnpm test` (it needs Chromium and the built CLI).

```sh
pnpm build                                  # the specs start apps/cli/dist/index.mjs; they fail with a hint if it is missing
pnpm exec playwright install chromium       # once (add --with-deps on a fresh Linux machine)
pnpm e2e                                    # all specs, Chromium
pnpm e2e signin                             # specs whose file name matches
LB_E2E_BROWSERS=all pnpm e2e                # also Firefox and WebKit, for smoke.spec.ts
pnpm e2e:zap                                # the ZAP baseline; needs Docker
pnpm docs:screenshots                       # build, run the @screenshots specs, rewrite docs/guide/img/admin/*.png
```

What runs: `e2e/server.ts` makes a temporary SQLite database and a random master key, creates the owner with the real
`livesearch-bridge admin init`, starts `serve` on a random loopback port with `LB_PUBLIC_URL` and a loopback fake OpenID
Connect provider (`e2e/idp.ts`, built on the fake of the auth tests; `/authorize` answers at once with a code for a
configurable test user, so the real redirect flow, PKCE and state run in the browser). The one switch that allows a
plain-http loopback provider is `LB_TEST_ENDPOINT`. Setup codes come from `livesearch-bridge admin setup-code` against the
same database. `e2e/fixtures.ts` gives every spec a `server` (one per worker, owner already bound), a `tokenServer`
(`LB_PANEL_TOKEN_SIGNIN=on`) and a `page` that fails its test on any Content-Security-Policy violation the browser reports.
Nothing real is contacted and no secret is needed.

Specs are one file per area under `e2e/specs/`: `setup` (first owner, setup code, redirect), `signin` (sign-in and out,
cookie flags, a refused person, a refusing provider), `token-signin`, `security` (cross-site form posts, CSRF layers,
headers on every page and asset, Host header), `account`, `keyboard`, `mobile` (360 px, every page of the navigation),
`smoke` (also in Firefox and WebKit) and `screenshots`. `visit()` in `e2e/helpers.ts` opens a page and checks its status,
the security headers, that it fits the viewport and that it has no WCAG 2.1 A/AA violation (axe).

**When you add a screen** (P5-04 to P5-07 and later): add a spec file for it (or a test in the area's file) using
`visit()`, cover its forms (CSRF, a refused role, an invalid value) and its keyboard path, add its page to the 360 px
check by giving it a navigation entry (`mobile.spec.ts` walks the navigation), and add a picture to
`screenshots.spec.ts` with `shot(page, '<name>')`, then run `pnpm docs:screenshots` and reference the new
`docs/guide/img/admin/<name>.png` from `docs/guide/admin.md`. Screenshots are taken at 1280 x 800, with times and ids
replaced by fixed values and names from the synthetic outdoor-store people in `e2e/server.ts`; do not seed anything else.

`pnpm e2e:zap` runs the OWASP ZAP baseline (passive) from the container image pinned by digest in `e2e/zap.ts` against
that throwaway server only: `/`, `/auth/login` and `/admin` without a session, then `/admin` spidered with a real owner
session (cookie obtained through the redirect flow, sent by ZAP's replacer; the spider is told to skip `/auth/logout`
and not to post forms). The run fails on any alert of risk Medium or High that `.zap/rules.tsv` does not list with a
reason, or if a report contains a secret of the run. Reports land in `zap-reports/` (gitignored). On Docker Desktop
(Windows, macOS, WSL) the script starts a small relay container so the container's `localhost` reaches the server. Renovate
proposes new digests of `ZAP_IMAGE`.

CI (`.github/workflows/e2e.yml`, not a required check because it is path-filtered): on pull requests that touch
`packages/admin-ui`, `packages/http-app`, `packages/auth`, `packages/storage*`, `apps/cli`, `e2e`, `.zap` or the workflow,
on pushes to main, **every Monday**, and on demand. Two jobs: Chromium with the browser cache (the HTML report and traces
are uploaded when it fails) and the ZAP baseline (the HTML reports are uploaded). A new ZAP finding in the weekly run
means a ZAP update or a changed dependency: fix it, or add an IGNORE with a reason.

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

## Fuzzing

The `fuzz*.test.ts` files state what must hold for any input and let [fast-check](https://fast-check.dev) look for a
counterexample: a parser answers a value or its own error, no text forges an envelope marker, no message repeats a
secret, no request ends in a 5xx. Generators and settings are in `packages/core/test/harness/fuzz.ts`.

- **Same run everywhere.** The seed is fixed and the number of cases bounded, so CI does not fail by chance.
- **On a failure** fast-check prints the seed, the path and the smallest input it found. Run the test again with that
  seed (`FUZZ_SEED=123 pnpm test:fuzz`) and, once fixed, add the input to an ordinary test next to the code.
- **A longer search:** `FUZZ_SEED=$RANDOM FUZZ_SCALE=50 pnpm test:fuzz` runs fifty times the cases from a new seed. Do it
  after changing a parser.

A new parser of outside input (a setting, header, body, cursor, document or upstream field) gets a property here: valid
input nearby (change one field of a good value), arbitrary input, and the check that matters for security. Check also
that some cases are accepted: a property over input that is always refused proves little. Keep one property
under two seconds or so.

## Live suite

Needs a sandbox data space you may read:

```sh
LB_LIVE_ENVIRONMENT_ID=… LB_LIVE_API_KEY=… [LB_LIVE_ENVIRONMENT=sandbox] [LB_LIVE_STORE_VIEW_CODE=…] [LB_LIVE_SKU=…] pnpm test:live
```

`live/tools.live.test.ts` runs every read tool once; with `LB_LIVE_ADMIN_API_KEY`, `LB_LIVE_ADMIN_PRIVATE_KEY_FILE` and
`LB_LIVE_ADMIN_GATEWAY` it runs the admin tools too, which only read.

It uses `live/readonly-fetch.ts`, which only allows POSTed queries to the fixed Live Search hosts. Assertions are
about shape; nothing a store returns is printed. Against a client's sandbox, run it only locally. `live.yml` (manual)
is for a dedicated demo sandbox and stays unconfigured until one exists.

## Schema drift watch

`pnpm schema:drift` introspects the live schemas and compares them with the snapshots in `scripts/fixtures`. It uses
the live suite's settings and read-only fetch, writes nothing and prints only names from the schema.

```sh
LB_LIVE_ENVIRONMENT_ID=… LB_LIVE_API_KEY=… [LB_LIVE_ENVIRONMENT=sandbox] pnpm schema:drift
# also the admin schema, with its own key pair:
LB_LIVE_ADMIN_API_KEY=… LB_LIVE_ADMIN_PRIVATE_KEY_FILE=/path/key.pem [LB_LIVE_ADMIN_GATEWAY=sandbox] …
```

Changes are sorted into three lists: breaking for our documents (a document no longer validates; something we select or
send was removed or changed incompatibly; a write input got a field a write would not send back), for review (it
touches what we use without breaking it) and the rest. Exit 1 on a breaking change, 2 when a schema cannot be read, 0
otherwise, also when no key is set. What counts as used comes from the documents themselves; every field of an input
type we send counts, sent or not. To accept a change, refresh the snapshot (`pnpm schema:snapshot`, or the admin spike's
`--schema`), review it and run the contract test.

`schema-drift.yml` runs it every Monday in the `live` environment (secrets `LB_LIVE_ENVIRONMENT_ID`, `LB_LIVE_API_KEY`
and, optionally, `LB_LIVE_ADMIN_API_KEY` and `LB_LIVE_ADMIN_PRIVATE_KEY`). If that environment has required reviewers,
each run waits for one.
