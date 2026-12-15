# ADR-0016: Worker host: D1, bootstrap, plan presets, limits on Workers

- Status: Accepted (2026-12-15)
- Date: 2026-12-15

## Context

Phase 4 runs the team server of ADR-0015 on Cloudflare Workers with D1, within the Free plan where possible. Every
piece of the server except the SQLite driver and the Node listener is already web-runtime code (ADR-0004). What is new
is the host, the D1 driver, how the first owner is created without a local database file, limits that must fit the
platform's per-invocation limits, limiters that work across isolates, scheduled jobs and a way to move a `serve`
database to a Worker.

Platform facts this ADR relies on (Cloudflare docs, December 2026; checked again on a staging Worker in P4-10):

| Limit | Free | Paid |
|---|---|---|
| CPU time per invocation | 10 ms | 30 s by default, configurable up to 5 min |
| External subrequests (`fetch`) per invocation | 50 | 10 000 by default |
| Subrequests to Cloudflare services (Durable Objects, KV, R2) per invocation | 1 000 | as configured |
| D1 queries per invocation (a `batch` counts as one) | 50 | 1 000 |
| Simultaneous open connections per invocation | 6 | 6 |
| Cron triggers per account | 5 | 250 |

The Rate Limiting binding counts calls to `limit({ key })` per Cloudflare location, over a period of 10 or 60 seconds
set in the Wrangler configuration. It has no cost argument and no refund, and its counts are eventually consistent.

## Decision

### Packages

| Package | Runtime | What |
|---|---|---|
| `packages/storage-d1` | web | `SqlDriver` over a D1 binding (`all`, `run`, `batch` = one D1 batch, which is one transaction) |
| `apps/worker` | web | The Worker: `fetch` (the shared `createApp`), `scheduled` (P4-07), a Durable Object class for the exact limiter (P4-04), `wrangler.jsonc`. Private, deployed from the repository, never published to npm. |

`apps/worker` is marked `"livesearchBridge": { "runtime": "web" }`, so `scripts/check-runtime-imports.ts` keeps Node
out of it. The Worker uses no `nodejs_compat` flag.

### Boot (P4-01)

- The first request in an isolate boots: it parses the configuration, builds the key ring, runs the shared migration
  runner (`migrate` from `packages/storage`, the same migrations as SQLite), refuses to serve when a stored secret
  names a key id no configured key has (as `serve` does), and builds the app. Concurrent requests wait on the same
  boot promise (single flight).
- A failed boot answers `503 {"error":{"code":"unavailable"}}` with `Retry-After`, logs the reason (never key material)
  and is retried after a backoff (1 s, doubling, at most 60 s) instead of on every request.
- The booted app lives in isolate scope: that is shared services (pools, caches, the key ring), not request state, so
  hard rule 3 holds. Changing a secret or a variable deploys a new version and so new isolates.
- The client address is `CF-Connecting-IP`. `LB_TRUST_PROXY` does not exist on the Worker.

### Configuration of the Worker

Bindings: `DB` (D1, required), `RATE_LIMIT_TOKEN`, `RATE_LIMIT_USER`, `RATE_LIMIT_CREDENTIAL`, `AUTH_FAILURES` (Rate
Limiting), `RATE_LIMITER` (Durable Object namespace, used only when `LB_RATE_LIMITER=durable-object`).

| Variable | Kind | Default |
|---|---|---|
| `LB_MASTER_KEY` | secret | required; the same format as on `serve` (comma-separated, the first seals) |
| `LB_BOOTSTRAP_SECRET` | secret | unset; set only while bootstrapping (below) |
| `LB_PLAN` | var | `free`; `free` or `paid` (presets below) |
| `LB_ALLOWED_HOSTS` | var | unset: any host Cloudflare routes to the Worker. Cloudflare delivers only the hostnames the Worker is bound to, so DNS rebinding does not apply; set it to refuse the `workers.dev` name once a custom domain is used. |
| `LB_ALLOWED_ORIGINS` | var | none |
| `LB_AUDIT_RETENTION_DAYS` | var | `90` |
| `LB_RATE_LIMITER` | var | `binding`; or `durable-object` |
| `LB_RATE_LIMIT_PER_MINUTE`, `LB_CREDENTIAL_RATE_LIMIT_PER_MINUTE` | var | as on `serve`; used by the Durable Object limiter. The binding's limits live in `wrangler.jsonc`, and `cf:setup` writes the same numbers there. |
| `LB_CALL_BUDGET`, `LB_CONCURRENCY`, `LB_CACHE`, `LB_LOG_LEVEL`, `LB_LIMITS_*` | var | as on `serve`, but never above the plan preset |

Unknown `LB_*` variables fail the boot, as on `serve`.

### First owner: bootstrap secret (P4-01, P4-05)

A Worker has no local database file, so `admin init` cannot run against it. Instead:

- `POST /admin/v1/bootstrap` exists only when `LB_BOOTSTRAP_SECRET` is set (at least 32 characters). It needs header
  `LB-Bootstrap-Secret` equal to the secret (compared in constant time) and works only while the database has no
  users; afterwards it answers `409` whatever the secret. Failures count against the authentication failure throttle.
- The body is either `{"owner":{"name":…,"email":…}}`, which does what `admin init` does (one atomic batch: owner,
  default workspace, grant, an `mcp` and an `admin` token, audit rows) and returns the two tokens once, or an import
  (below).
- `pnpm cf:setup` generates the secret, sets it, deploys, calls the endpoint, prints the tokens and the connect
  snippet, then deletes the secret (a new version without it). The endpoint is then gone, not only refused.

### Plan presets and per-call budgets (P4-03)

`LB_PLAN` picks a preset. Every per-call setting is capped by it; a larger value fails the boot.

| Setting | `free` | `paid` |
|---|---|---|
| Upstream requests per HTTP request (shared by every call in a JSON-RPC batch) | 30 | 900 |
| Call budget ceiling | 20 | 100 |
| Concurrency per credential | 4 | 6 |
| Upstream timeout | 15 s | 20 s |

The ceiling per HTTP request is not 50 (Free) or 10 000 (Paid), the external subrequest limits, because the server
also writes to D1, and D1's own per-invocation limit (50 on Free, 1 000 on Paid) is the one that binds. The platform
documents the two limits on different pages; the subrequest page's "1 000 subrequests to Cloudflare services" does not
cover D1 queries. The arithmetic, for one HTTP request, one line per D1 query:

| D1 queries | How many |
|---|---|
| Token lookup (token and user in one query), last-used update | 2 |
| Access lookup (user, workspace, grant, scopes and credentials in one query) | 1 |
| `whoami` reading today's usage (only when the request carries a `whoami` call) | 1 |
| Audit row and daily counters of a finished call, written as one D1 batch | 1 per call, at most 10 calls (`MAX_BATCH_MESSAGES`) |
| Daily quota, one atomic `takeUsage` per upstream attempt (a workspace that has a quota) | 1 per attempt |
| The first refusal by the quota reads the day's total once; later attempts of the request fail from memory | 1 |

Worst case on Free: 3 + 1 + 10 + 30 + 1 = **45** of 50, and at most 30 of 50 external subrequests (retries are
attempts, so they count). On Paid: 3 + 1 + 10 + 900 + 1 = 915 of 1 000. `worstCaseD1Queries` in `apps/worker/src/plan.ts`
computes it and a test keeps the preset honest, so changing a number or adding a query to the path of a request fails
a test instead of a request in production. A workspace without a quota does not count attempts one by one: the finished
call adds its attempts to the day in the same batch as its audit row, so its attempts cost no D1 query.

Before this change the audit row and the counters were two queries per call and every attempt wrote its usage even
without a quota, which would have made 10 calls of 4 attempts (the first draft's ceiling of 40) cost 3 + 1 + 20 + 40 = 64 queries: over
the limit while staying under 50 external requests. Two changes brought it down: `Storage.recordToolCall` (the audit row and the counters in
one batch) and counting attempts at the end of the call when there is no quota. The daily quota stays atomic and never
overshoots: `takeUsage` is still one statement per attempt, and a call's attempts are not counted a second time.

- A tool whose declared cost exceeds the effective call budget is hidden, as it is everywhere (ADR-0009); the
  effective budget is the smallest of the workspace budget, the grant budget, the server's `LB_CALL_BUDGET` and, on a
  Worker, the per-HTTP-request ceiling, so a tool that could never finish is not offered either. `whoami` lists the
  tools hidden this way by name (`hiddenByBudget` in its structured result, and a note), on `serve`, on stdio and on a
  Worker alike: the list comes from the same registry selection that hides them.
- The per-HTTP-request ceiling is a second budget around the per-call ones, because the platform counts subrequests
  and D1 queries per invocation, not per tool call. It is taken before the rate limit and the quota are asked, so an
  attempt it refuses costs no D1 query. When it runs out, the remaining calls of the batch fail with
  `LB_BUDGET_EXHAUSTED` and a hint to send them in another request. `serve` has no such ceiling.
- Composite tools stay within the Free preset by their declared cost: `check_search_queries` 20, `diagnose_product_visibility`
  9, `scan_listing_quality` and `diagnose_facet` 6, all at most the call budget of 20 and the ceiling of 30, so none is
  hidden on Free. Two `check_search_queries` calls in one batch do not both fit the ceiling; the second reports its
  phrases as not run. A test asserts that every tool's cost fits the Free preset. Their CPU is measured by P4-09
  (`pnpm bench:cpu`): in Node, against the fake, `check_search_queries` with 20 phrases takes roughly two thirds to 85% of
  Free's 10 ms; the figure on workerd is checked on a staging Worker (P4-10), and a lower cap is the remedy if it
  exceeds the limit.

### Rate limiting on Workers (P4-04)

- `RateLimiter.take`/`takeAll` may return a promise; the Node limiter stays synchronous. `apps/worker/src/limiters.ts`
  builds both limiters from the environment. A limiter never throws: when it cannot decide (a binding error, a
  Durable Object error or a 2 s timeout) it answers "ok" and logs the error name. A binding the chosen mode needs but
  the deployment lacks fails the boot (`ConfigError` naming it), so a missing binding is never silent "unlimited".
- Default (`binding`): the Rate Limiting bindings `RATE_LIMIT_TOKEN`, `RATE_LIMIT_USER` and `RATE_LIMIT_CREDENTIAL`, one
  per key class, with the per-minute numbers in `wrangler.jsonc` (120, 240, 600; the serve defaults). The key passed to
  `limit()` is the full bucket key. One unit is one `limit()` call, so a call of cost `n` makes `n` calls (in
  parallel). The binding cannot refund, so `takeAll` is not all-or-nothing: it goes key by key and stops at the first
  refusal, and units taken from earlier keys stay taken. Counts are per Cloudflare location and eventually
  consistent, so the limits are approximate across the fleet. `Retry-After` on a refusal is the binding period (60 s),
  since the binding does not say when it will admit again. `LB_RATE_LIMIT_PER_MINUTE` and
  `LB_CREDENTIAL_RATE_LIMIT_PER_MINUTE` do not apply here (the limits are in the Wrangler file; boot logs a warning if
  they are set).
- Opt-in (`durable-object`): an exact token-bucket limiter in a SQLite-backed Durable Object class `RateLimiterDO`,
  exported from the Worker, binding `RATE_LIMITER`, migration `new_sqlite_classes` (SQLite-backed objects are
  available on the Free plan). One RPC `take(keys, cost, perMinute)` is one synchronous SQL transaction, so the take
  over all keys is atomic and calls do not interleave. The object's own clock is used. Limits come with each call, from
  `LB_RATE_LIMIT_PER_MINUTE` (token; user is twice that) and `LB_CREDENTIAL_RATE_LIMIT_PER_MINUTE`, so nothing about
  limits is stored. Object names: every key of one call goes to one object, `u:{userId}` when the call names a
  `user:{id}` or `credential:user:{id}` bucket (so the token and user buckets of one user, and the pass-through
  buckets, share an object), else `c:{credentialId}` for `credential:{id}` (one object per stored credential). Every
  `takeAll` the app makes (`[token, user]`, `[credential]`, `[credential, credential:user]`) therefore hits one
  object. Consequence: a pass-through key's bucket is per user (two users who paste the same key get one bucket each),
  which is what a per-user cap on caller-chosen keys wants.
- Bounded storage: a bucket idle for 60 s is full again and equals no bucket. A write arms one alarm (61 s later) that
  deletes rows idle for 60 s and re-arms itself while rows remain, so an idle object empties and then costs nothing.
  Rows per object are bounded by the credential and user limits, since minting a bucket costs a unit.
- Cost and latency: one Durable Object request per check (a tool call can cost several: the request, plus one per
  upstream attempt for the credential bucket). Requests to a Durable Object count against the plan's quotas (Free:
  100 000 requests and 100 000 SQL rows written per day for the account; an allowed check writes one row per bucket,
  so a token-and-user check writes two, which makes about 50 000 checks a day the Free ceiling). Prefer the default
  limiter on Free unless exact shared limits matter more than that headroom. The added latency is not claimed here: `scripts/worker-limiter-latency.ts`
  measures the added median and p95 on a deployed Worker (P4-10).
- The authentication failure throttle uses the `AUTH_FAILURES` binding (20 per 60 s) keyed by client address in both
  modes: a failure calls `limit()`, and a refused `limit()` answers `429` with `Retry-After: 60`. A valid token is
  still verified first and never counted. The 21st failure inside a window is the first refused, one later than the
  in-memory throttle (which refuses the 20th).

### Scheduled jobs (P4-07)

One cron trigger (every 6 hours) runs the audit purge (rows older than `LB_AUDIT_RETENTION_DAYS`, at most 10 batches
of 1 000 per run) and the master-key re-seal (at most 100 records per run, while any record is sealed under a key
other than the first). Each job that did something, or failed, writes one audit row with action `admin`, name
`job.audit-purge` or `job.rotate-keys`, no user, and its outcome.

- The logic lives in `packages/http-app/src/jobs.ts` and reuses `rotate` of the auth package (the CLI's re-seal) with a
  new `limit`, and `Storage.purgeAudit` with a chunk size and a chunk bound; nothing is copied. A record changed by
  someone else while the re-seal runs is a conflict (compare-and-swap), left for the next run, exactly as in the CLI.
- The row is written after the work, so it can say what happened: `outcome` is `ok`, `partial` (some records could not
  be opened or changed meanwhile) or `error`; `target` carries counts only (`deleted=10000 more=possible
  retentionDays=90`, `resealed=100 conflicts=0 failed=0 remaining=150`). The CLI's `audit purge` and `rotate-keys` write
  theirs inside the batch of the change; a job that dies between the change and its row leaves a change without a row,
  which the next run's counts make visible (`remaining`).
- A run that found nothing to do writes no row, so an idle server's audit log does not grow. A record that can never be
  opened (malformed, unknown key) makes every run a `partial` one, by design: that is the alarm.
- The handler boots through the same single-flight booter as `fetch`. If boot fails no job runs; the failure is logged
  and one `error` row per job (`target` `failed=boot`) is written where the database still answers.
- The handler hands the whole run to `ctx.waitUntil` and awaits it; each job catches its own failure, so one job failing
  does not stop the other and the run never rejects.
- Both jobs make a bounded number of D1 queries (the purge at most 10 deletes, the re-seal one page, one batch and two
  reads), well inside the subrequest limits of the Free plan.

### Moving from `serve` to a Worker (P4-08)

- `livesearch-bridge admin export --out <file>` (local database only) writes an encrypted bundle: the users,
  credentials, scopes, workspaces, grants and device-token hashes, as JSON sealed with AES-256-GCM under a fresh
  random transfer key. Credentials are opened with the server's ring and are plain only inside the sealed bundle. The
  transfer key is written to a separate file (mode 0600) or printed once to stderr, never next to the bundle. The audit
  log is not exported.
- `POST /admin/v1/bootstrap` with `{"import": <bundle>}` and header `LB-Transfer-Key` on an empty database opens the
  bundle and writes everything in one batch, re-sealing each credential under the Worker's first master key. Device
  tokens keep working. `livesearch-bridge admin import --url … --bundle … --key-file …` is the client for it.
- Format (P4-08): a JSON envelope `{format: "livesearch-bridge-transfer", version: 1, alg: "AES-256-GCM", nonce,
  ciphertext}` (base64url). The associated data is `livesearch-bridge-transfer:v1`. The plaintext holds `payloadVersion`
  1 and the rows; each credential carries its key, and its status is reset to `unknown` on import. Revoked and expired
  tokens are left out. The import is refused above 900 writes (D1 Free allows 1 000 statements an invocation), validates
  everything before writing, and records `database.import` plus one `credential.create` row per credential.
- `pnpm cf:setup --for-import` deploys an empty Worker for it; `admin import --local` does the same into an empty local
  database.

### Tests (P4-06)

The Worker suites run with Miniflare (workerd) from the repository's Vitest: the storage contract suite against
Miniflare's D1, and the authorization and isolation matrix of P3-14 against the built Worker through `dispatchFetch`,
with upstream requests routed to the fake. The matrix is not copied: its files take a `Target` and run unchanged against
the in-process app and the Worker, which gets every generated case (`docs/dev/testing.md`). The wrangler `alias` block
bundles the workspace packages from source, so the tests (and `pnpm build`) never depend on a stale package `dist`.
The scheduled handler is tested by triggering the platform's scheduled event.

## Consequences

- One app, one storage implementation and one migration list serve both hosts; only the driver, the limiter and the
  entry differ.
- The binding limiter is approximate; teams that need exact shared limits pay for Durable Object requests.
- The Free plan cannot run the most expensive composite calls in one batch; the error says why.
- The Free ceiling (30) is lower than the platform's 50 external subrequests because D1 queries share the invocation's
  budget of 50; a Worker that moves its audit trail elsewhere could raise it.
- A Worker's audit log starts on the day of the move.
