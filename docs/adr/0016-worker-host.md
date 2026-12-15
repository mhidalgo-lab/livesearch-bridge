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
| Subrequests to Cloudflare services (D1, Durable Objects) per invocation | 1 000 | as configured |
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
| Upstream requests per HTTP request (shared by every call in a JSON-RPC batch) | 40 | 1 000 |
| Call budget ceiling | 20 | 100 |
| Concurrency per credential | 4 | 6 |
| Upstream timeout | 15 s | 20 s |

- A tool whose declared cost exceeds the workspace's effective call budget is hidden, as it is everywhere
  (ADR-0009); `whoami` lists the tools hidden by the budget or the plan, by name.
- The per-HTTP-request ceiling is a second budget around the per-call ones, because the platform counts subrequests
  per invocation, not per tool call. When it runs out, the remaining calls of the batch fail with `LB_BUDGET_EXHAUSTED`.
- Composite tools (`check_search_queries`, `scan_listing_quality`, `diagnose_facet`, `diagnose_product_visibility`)
  stay within the Free preset; their CPU per call is measured by P4-09.

### Rate limiting on Workers (P4-04)

- `RateLimiter.take`/`takeAll` may return a promise; the Node limiter stays synchronous.
- Default (`binding`): the Rate Limiting binding, one binding per key class with the per-minute numbers in
  `wrangler.jsonc`. One unit is one `limit()` call, so a call of cost `n` makes `n` calls. The binding cannot refund,
  so `takeAll` is not all-or-nothing here; it is per location and approximate. Documented as such.
- Opt-in (`durable-object`): an exact token-bucket limiter in a SQLite-backed Durable Object. The token and user
  buckets of one user live in one object (named by the user id), so `takeAll` is atomic there; credential buckets live
  in one object per credential. Costs one Durable Object request per check; P4-04 measures the added latency on a
  staging Worker.
- The authentication failure throttle uses the `AUTH_FAILURES` binding keyed by client address (20 per 60 s): a
  failure calls `limit()`, and a refused `limit()` answers `429`. A valid token is still verified first.

### Scheduled jobs (P4-07)

One cron trigger (every 6 hours) runs the audit purge (rows older than `LB_AUDIT_RETENTION_DAYS`, at most 10 batches
of 1 000 per run) and the master-key re-seal (at most 100 records per run, while any record is sealed under a key
other than the first). Each job that did something, or failed, writes one audit row with action `admin`, name
`job.audit-purge` or `job.rotate-keys`, no user, and its outcome.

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
with upstream requests routed to the fake.

## Consequences

- One app, one storage implementation and one migration list serve both hosts; only the driver, the limiter and the
  entry differ.
- The binding limiter is approximate; teams that need exact shared limits pay for Durable Object requests.
- The Free plan cannot run the most expensive composite calls in one batch; the error says why.
- A Worker's audit log starts on the day of the move.
