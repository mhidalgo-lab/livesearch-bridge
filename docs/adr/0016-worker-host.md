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
| Cron triggers per account | 5 | 1 000 |

Checked on 2026-12-15 (P4-10): the D1 limits page gives 50 queries per Worker invocation on Free and 1 000 on Paid, and
says a `db.batch()` counts as one, so the presets' 50 is right. The cron limit was met for real: a Free account with
four other cron triggers refused the fifth Worker's trigger (API code 10072, "limit of 5 cron triggers per account"),
and the Paid figure in the platform's own message is 1 000. The CPU limit is not a hard per-request line, see the staging
results below.

*Update, 2026-12-24:* the D1 limits page now gives 1 000 queries per invocation on Free and 10 000 on Paid. The presets
stay as they are: the Workers limits page names D1 among the services whose requests count as subrequests (50 on Free)
without saying how they are counted, and CPU is the tighter limit on Free anyway.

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
  and is retried after a backoff (1 s, doubling, at most 60 s) instead of on every request. A boot that has not
  finished after 10 s counts as failed (a stuck D1 call must not hold every request for good); a boot that finishes
  late is kept, so the next call finds it ready. The scheduled handler retries the boot once, skipping the backoff
  (the next cron run is a period away); a boot already in flight is joined, not repeated.
- The booted app lives in isolate scope: that is shared services (pools, caches, the key ring), not request state, so
  hard rule 3 holds. Changing a secret or a variable deploys a new version and so new isolates.
- The client address is `CF-Connecting-IP`. `LB_TRUST_PROXY` does not exist on the Worker. A value that is not an IP
  address (also on `serve`, where the peer address always is one) is counted as `unknown`, never by its text, so a
  caller cannot mint throttle keys.
- `/readyz` reuses its whole result for 5 s per isolate (concurrent probes share one check), so a flood of probes
  costs one set of D1 queries per interval. Unknown-token floods are not cached; put a WAF or rate rule in front
  (THREAT_MODEL T35).
- Wrangler `vars` may be JSON numbers or booleans: they are written as text (`String()`), so `"LB_CALL_BUDGET": 7`
  works. An array or an object fails the boot naming the setting. A setting that takes words (`LB_CACHE` is `on` or
  `off`) refuses `false`, naming itself.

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
| `LB_AUDIT_RETENTION_DAYS` | var | `90` (see "Audit growth" under scheduled jobs; the Free preset keeps 90, because the plan's 100 000 rows written a day bound it first) |
| `LB_RATE_LIMITER` | var | `binding`; or `durable-object` |
| `LB_RATE_LIMIT_PER_MINUTE`, `LB_CREDENTIAL_RATE_LIMIT_PER_MINUTE` | var | as on `serve`; used by the Durable Object limiter. The binding's limits live in `wrangler.jsonc`, and `cf:setup` writes the same numbers there. |
| `LB_CALL_BUDGET`, `LB_CONCURRENCY`, `LB_CACHE`, `LB_LOG_LEVEL`, `LB_LIMITS_*` | var | as on `serve`, but never above the plan preset |
| `LB_CACHE_MAX_BYTES` | var | the preset's cache size (below); may only lower it, at least 1 MiB |

Unknown `LB_*` variables fail the boot, as on `serve`.

### First owner: bootstrap secret (P4-01, P4-05)

A Worker has no local database file, so `admin init` cannot run against it. Instead:

- `POST /admin/v1/bootstrap` exists only when `LB_BOOTSTRAP_SECRET` is set (at least 43 characters: 256 bits as
  base64url, and it must be generated, for example `openssl rand -base64url 32` or 32 random bytes encoded as
  base64url; the comparison runs before the throttle, so the length is the defence against guessing). It needs header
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
| Upstream requests per HTTP request (shared by every call in a JSON-RPC batch) | 28 (30 before ADR-0022) | 900 |
| Call budget ceiling | 8 | 100 |
| Concurrency per credential | 4 | 6 |
| Upstream timeout | 15 s | 20 s |
| Response cache size (estimated heap; `LB_CACHE_MAX_BYTES` may lower it) | 16 MiB | 32 MiB |

The response cache is isolate-wide and its size is a dependency the host passes in (`AppDeps.cacheMaxBytes`; `serve`
keeps its 128 MiB). A Worker isolate has 128 MB in all, shared by every request it serves at once, so the cache gets
an eighth (Free) or a quarter (Paid) of it. A cached entry larger than a quarter of the cache is not stored.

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
| Monitors (ADR-0022): the list, read once a request, and the runs of each `get_monitor_history` call | 1, and 1 per such call |

Worst case on Free, with 6 `get_monitor_history` calls and 4 that use up the attempts: 3 + 1 + 10 + 7 + 28 + 1 = **50** of
50, and at most 28 of 50 external subrequests (retries are attempts, so they count). On Paid: 3 + 1 + 10 + 2 + 900 + 1 = 917 of 1 000. `worstCaseD1Queries` in `apps/worker/src/plan.ts`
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
- Free's call budget ceiling is 8 (it was 20 until P4-10), chosen from the CPU measured on the platform (staging results
  below): the composites whose work cannot fit Free's 10 ms are not offered there. `check_search_queries` (cost 20) and
  `diagnose_product_visibility` (cost 9) are hidden on Free, and `whoami` names them; every other tool costs at most 6
  (`scan_listing_quality` and `diagnose_facet` 6, `compare_search_scopes` 4) and stays. Paid hides none. A test pins the
  hidden pair. The D1 arithmetic is unchanged: it depends on the request ceiling (30 then), not on the call budget. On Free
  a call can still spend up to 8 upstream requests, so one request fills its ceiling of 30 with four calls of the
  most expensive tools.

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
  limiter on Free unless exact shared limits matter more than that headroom. Measured on a staging Worker (below): about 155 ms more at the median
  than the binding, from one client location.
- The authentication failure throttle uses the `AUTH_FAILURES` binding (20 per 60 s) keyed by client address in both
  modes: a failure calls `limit()`, and a refused `limit()` answers `429` with `Retry-After: 60`. A valid token is
  still verified first and never counted. The 21st failure inside a window is the first refused, one later than the
  in-memory throttle (which refuses the 20th).

### Scheduled jobs (P4-07)

One cron trigger (hourly: still one trigger, the account's count is unchanged) runs the audit purge (rows older than
`LB_AUDIT_RETENTION_DAYS`, deleted in chunks of 1 000 until none are left or the run's budget of 16 chunks, hence 16
queries, and 20 s is spent; the same run deletes the daily and per-tool usage rows older than the retention, and the
sign-in state that can no longer be used, in three more queries) and the master-key re-seal (at most 100 records per run, while any record is sealed under a key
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
- Audit growth. One token at 120 calls a minute writes about 172 000 audit rows a day. The old purge (10 x 1 000 every
  6 hours, 40 000 a day) could not keep up. The hourly run removes up to 384 000 rows a day, more than one busy token
  writes. The budget of 16 audit purge queries (plus 5 for usage and sign-in state) is chosen for the Free plan's 50 D1 queries per invocation: boot (migration
  check, one key check page), the re-seal (one page, one batch, the final count) and the two job rows take well under
  30 more. A run that stops with rows left reports `partial` with `more=possible`: that is the signal to lower the
  retention or the call rate. D1 on Free stores 5 GB per account (10 GB per database at most; Paid is billed per GB-month),
  an audit row is a few hundred bytes with its indexes, and 90 days of 30 000 calls a day is a few GB at most, so
  storage is not the first limit on Free. The first limit is 100 000 D1 rows written a day: each call writes an audit
  row, a usage counter and a token's last-used time, and every purged row is a row written too, so about 25 000 calls
  a day is the Free ceiling; a shorter default retention would not change that, so the default stays 90 days. (The
  "500 MB per database" figure of an older plan page does not match the current documentation checked for this ADR;
  check `wrangler d1 info` for the size.) Cutting `LB_AUDIT_RETENTION_DAYS` is the lever for storage.
- A run that found nothing to do writes no row, so an idle server's audit log does not grow. A record that can never be
  opened (malformed, unknown key) makes every run a `partial` one, by design: that is the alarm.
- The handler boots through the same single-flight booter as `fetch`, but retries a failed boot once, skipping the
  backoff. If boot still fails no job runs; the failure is logged
  and one `error` row per job (`target` `failed=boot`) is written where the database still answers.
- The handler hands the whole run to `ctx.waitUntil` and awaits it; each job catches its own failure, so one job failing
  does not stop the other and the run never rejects.
- Both jobs make a bounded number of D1 queries (the purge at most 20 deletes, the re-seal one page, one batch and two
  reads), inside the 50 queries of an invocation on the Free plan with margin.
- Key rotation on Workers. Put the new key first in `LB_MASTER_KEY` (`new,old`), deploy, wait for the old versions to
  drain (an isolate of the old version still seals new credentials under the old key), let the cron re-seal until
  `job.rotate-keys` reports `remaining=0`, and only then remove the old key in another deploy. Removing it earlier
  makes the boot refuse to serve, because a stored secret names a key no configured key has.
- An audit write failure does not fail the tool call: the result is still returned and the failure is logged
  (`audit write failed`, the error class only). On a Worker the D1 per-invocation budget makes a failed write more
  likely if the arithmetic above is ever exceeded, so a gap in the audit log is a signal to re-check it.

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
  everything before writing (the admin API's invariants too: token lifetime at most 365 days, at most 20 live tokens
  per user, an `admin` token only for an owner or admin, a `defaultScope` among the workspace's scopes, no scopes on a
  pass-through workspace, an optimizer scope without a credential and every other scope with one, grants within
  their workspace; errors name fields, never values), and records `database.import` plus one `credential.create` row per credential.
- `pnpm cf:setup --for-import` deploys an empty Worker for it; `admin import --local` does the same into an empty local
  database.

### Staging results (P4-10, 2026-12-15)

Measured on a real Worker deployed with `pnpm cf:setup` to a Workers Free account (D1 in the account's default location,
client in South America, one request at a time, 30 samples per type, no storefront catalogue: a fake key and a made-up
environment id, so upstream answers `403`). CPU comes from the platform's analytics (`workersInvocationsAdaptive`,
microsecond quantiles) and agrees with the whole-millisecond `cpuTime` of `wrangler tail --format json`. Node figures
are the committed baseline of `pnpm bench:cpu` (`scripts/bench/baseline.json`).

| Request | CPU p50 | CPU p75 | Node baseline | Ratio |
|---|---|---|---|---|
| `GET /healthz` (warm) | 0.8 ms | 1.4 ms | n/a | |
| Admin `GET /admin/v1/users` | 3.5 ms | 4.0 ms | n/a | |
| MCP `tools/list` | 8.3 ms | 10.7 ms | 2.5 ms | 3.3 |
| MCP `whoami` (one D1 read more) | 10.0 ms | 13.6 ms | 3.3 ms | 3.0 |
| MCP `search_products`, upstream refused (`403`, one upstream request) | 8.6 ms | 12.0 ms | 2.8 ms | 3.1 |
| Boot (first request of an isolate: migration check, key ring, app) | 28 to 148 ms, median about 55 ms (13 isolates) | | cold start 63 to 83 ms wall | |
| Scheduled run that found nothing to do (includes a boot) | 29 ms | | | |
| Durable Object `take` RPC | 0 to 1 ms | | | |

This is the first round, before the optimisation described below.

Findings:

- **Workerd costs about three times the Node baseline** for the same MCP request, so the Node benchmark is a regression
  meter and its 10 ms line is not a prediction: a request that takes 3.3 ms in Node takes 10 ms on the platform.
- **Free's 10 ms is exceeded by the median of every MCP request and by every boot.** All 504 requests of the session still
  succeeded (no `exceededCpu` outcome, no error): the platform documents that "each isolate has some built-in flexibility
  to allow for cases where your Worker infrequently runs over the configured limit" and terminates a Worker that hits the
  limit consistently. The measured medians are at that line, so Free is a plan for trying the server out and for a
  handful of users, not one to promise capacity on. This could not be pushed further on the staging account, because
  `limits.cpu_ms` can only be set on a paid plan (API code 100328), so the exact enforcement point is not measured.
- The admin API costs 3.5 ms, so about 5 ms of an MCP request is the MCP layer. The optimisation of the same phase is
  described below ("After the optimisation").
- Tools that call upstream add to this. Nothing with a catalogue could be run, so `check_search_queries`,
  `diagnose_product_visibility` and the other composites are **not measured on the platform**. At the observed ratio of 3,
  their Node figures (`check_search_queries` with 20 phrases 8.6 ms, with 8 phrases 4.9 ms, `diagnose_product_visibility`
  3.9 ms) become roughly 26, 15 and 12 ms.
- The cap, decided by the owner after these numbers: Free's call budget ceiling is 8, which hides `check_search_queries` and
  `diagnose_product_visibility` on Free (see the presets). Paid has no such limit (30 s of CPU by default).
- Wall time of an authenticated request is dominated by D1 round trips: `tools/list` p50 about 460 to 520 ms against
  `/healthz` at about 40 ms, three D1 queries on the path, so roughly 150 ms each from the test client's location. D1's
  location (`--location` at creation) matters more than anything the Worker does.

#### After the optimisation (P4-10, second round)

A CPU profile of the in-process path (`node --cpu-prof`, 400 requests) showed where the MCP layer goes. Building the
server for each request was about a quarter of a `tools/list` and of a call in Node, and more than half of that building
was `completableArguments`: a fresh set of zod schemas for every prompt argument, used only by a `completion/complete`
request. The rest is the SDK's own handling, the web `Request`/`Response` objects, WebCrypto (the token hash and opening
the credential), and the database. Two changes followed:

- A request that holds nothing but `tools/call` messages registers only the tools it calls (no other tool, no prompts, no
  resources): `buildMcpServer` went from 0.55 ms to 0.015 ms in Node. The tools are chosen from what the user is granted;
  a name outside the grant stays unknown, and when none of the called names is granted the full server is built, so the
  refusal is the same text as before.
- Prompt arguments are built with completion only when the request is a `completion/complete`; the `completions`
  capability is still declared, so `initialize` and `prompts/list` answer as before (`buildMcpServer` full: 0.55 to 0.17 ms).

Nothing is cached across requests, so hard rule 3 is untouched: the per-isolate caches that already existed (the JSON
Schema conversions of the tool definitions) are request-independent, and nothing keyed by a user or a token was added. The
credential, which is opened for each request, is not cached, on purpose: that would keep storefront keys in memory between
requests. `packages/http-app/test/slim-server.test.ts` checks that interleaved requests of differently granted users never
see each other's tools and that an ungranted tool is refused exactly like an unknown one.

Node (`pnpm bench:cpu`, the baseline was updated in the same commit because the figures dropped by about a fifth):
`tools/list` 2.5 to 2.0 ms, `whoami` 3.3 to 2.7, `search_products` 2.8 to 2.1, `check_search_queries` with 20 phrases 8.6 to
7.1, `diagnose_product_visibility` 3.9 to 4.3 (noise: it spends its time in upstream parsing).

On the platform, same method and client, Free account, 30 samples per type (analytics p50 / p75 in ms; the sampled
analytics hold fewer rows than were sent for some types, so the whole-millisecond `cpuTime` of `wrangler tail` is
given too):

| Request | Before p50 / p75 | After p50 / p75 | `wrangler tail` p50 before / after |
|---|---|---|---|
| Admin `GET /admin/v1/users` | 3.5 / 4.0 | 3.6 / 4.3 | 3 / 3 |
| MCP `tools/list` | 8.3 / 10.7 | 7.1 / 9.4 | 8 / 7 |
| MCP `whoami` (with its connection check, one upstream request) | 10.0 / 13.6 | 9.4 / 10.8 | 10 / 9 |
| MCP `search_products`, upstream refused | 8.6 / 12.0 | 5.6 / 9.1 (12 sampled rows) | 8 / 8 |
| Boot, first request of an isolate | 28 to 148, median about 55 | 34 to 123 (4 isolates) | |

So the optimisation is worth about 1 to 1.5 ms of an MCP request (10 to 15 percent), less than the profile promised: on
workerd the time is mostly the SDK, the web objects and WebCrypto that this server does not control. It does not bring the
median under 10 ms with margin, and boots, which are not helped, stay at 30 to 120 ms. The Free cap of 8 stays the
protection, and Paid stays the advice for a team. Further savings would need a lighter MCP path (answering `tools/list`
without the SDK, or the SDK reusing a server across requests, which its stateless handler does not allow) and a cheaper
boot; neither is attempted here.

Rate limiter latency (`scripts/worker-limiter-latency.ts`, 60 samples each, 0.9 s apart, `tools/list` p50 and p95; the
`/healthz` baseline is not comparable because `tools/list` also does the authentication and D1 work, so compare the two
modes with each other):

| Mode | `tools/list` p50 | p95 | Worker CPU p50 |
|---|---|---|---|
| `binding` (first run) | 516 ms | 580 ms | 4.1 ms |
| `binding` (second run, after the Durable Object run) | 518 ms | 1 330 ms | |
| `durable-object` | 671 ms | 752 ms | 4.5 ms |

The Durable Object limiter adds about **155 ms at the median** from this client (the object lives in one location and the
request goes there and back), and about 0.1 ms of CPU. The binding adds no measurable latency (it is answered at the
edge). This confirms the advice to prefer the binding unless exact shared limits matter.

Other things verified on the platform:

- `cf:setup` on a new Worker: database created, secrets set, deployed, owner created, tokens shown once and written to a
  file, bootstrap secret deleted. Right after the deletion one request still got `409` from an old isolate; a few
  seconds later the route answered `401` (it no longer exists and the admin middleware answers). `/healthz`, `/readyz`,
  the admin API, `initialize`, `tools/list` (13 tools) and `whoami` worked.
- A storefront key refused by Live Search is reported inside the envelope: `LB_UPSTREAM_FORBIDDEN` with its hint, on the
  scope check at creation and on a tool call.
- Export and import (P4-08) on a second Worker deployed with `--for-import`: the bundle was accepted, the old admin and
  `mcp` tokens worked on the Worker, the credential was opened (the upstream received it and refused it), the endpoint was
  closed by the second `cf:setup` run, and `database.import` was in the audit log.
- The cron trigger fired on its own at the top of the hour; the run booted the app and, with nothing to purge or
  re-seal, wrote no audit row, as designed. The re-seal and purge paths are covered by the Miniflare tests, not on staging.
- The Durable Object limiter works on Free (a SQLite-backed class; the alarm ran), and the Worker's `RATE_LIMITER`
  namespace is deleted with the Worker.
- Everything was removed afterwards: both Workers, both D1 databases, and the Durable Object namespace.

Defects found by running the script, and fixed in it: wrangler 4.17x answers `Worker "<name>" not found.` for a missing
Worker, which the "no such Worker" check did not know, so a first deploy stopped; the Rate Limiting namespace ids of the
template are placeholders shared by every Worker of an account that uses the same numbers (another Worker of the test
account already used them), so `cf:setup` now derives four ids from the Worker name (`--ratelimit-namespace-base`
overrides); a Free account that has used its cron triggers got the code uploaded but a failed exit, so the script now says
so and offers `--no-cron`; wrangler's colours are switched off so its answers can be matched.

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
- A refused attempt costs no upstream request and is not counted: the audit row and the day's total count only the
  attempts the request ceiling, the credential rate limit and the quota admitted (`ToolContext.admittedRequests`). The
  per-call budget still counts an attempt when it is made, as before.
- The Free ceiling (28) is lower than the platform's 50 external subrequests because D1 queries share the invocation's
  budget of 50; a Worker that moves its audit trail elsewhere could raise it.
- A Worker's audit log starts on the day of the move.
