# ADR-0015: Team server: storage, sealed keys, device tokens, HTTP surface

- Status: Accepted (2026-12-14)
- Date: 2026-12-14

## Context

Phase 3 adds `livesearch-bridge serve`: a Node server (and a Docker image) for a team, with the same core tools as
stdio (ADR-0004, ADR-0005). It stores storefront keys, so it needs storage, encryption at rest, authentication before
OAuth exists (phase 6), limits per tenant and an audit trail. Phase 4 runs the same server on Workers and D1, so
every piece except the SQLite driver and the Node listener must be web-runtime code.

## Decision

### Packages

| Package | Runtime | What |
|---|---|---|
| `packages/storage` | web | `SqlDriver` (async `all`/`run`/`batch`), forward-only migrations, the `Storage` implementation in SQLite SQL (D1 speaks the same dialect), the shared contract suite |
| `packages/storage-sqlite` | node | `SqlDriver` over the built-in `node:sqlite` (WAL, busy timeout, file mode 0600) |
| `packages/auth` | web | key ring and sealing, device tokens, failure throttle, access resolver (ADR-0014) |
| `packages/http-app` | web | Hono app: `/mcp/{workspace}`, `/admin/v1/*`, health, limits, audit |
| `apps/cli` | node | `serve`, `admin …`, `rotate-keys`, `audit purge`, `healthcheck`; bundles every workspace package |

All new packages are private and bundled into the one published package, as core is.

### Sealing (P3-03)

- AES-256-GCM through WebCrypto, a fresh 96-bit random nonce per seal, associated data
  `lb:v1:{kind}:{recordId}` so a sealed value cannot be moved to another record or kind.
- Stored form: `v1.{kid}.{nonce base64url}.{ciphertext base64url}`. `kid` is the first 8 hex characters of SHA-256 of
  the raw key, so it identifies a key without revealing it.
- Master keys come from `LB_MASTER_KEY` (comma-separated, base64 or base64url of 32 random bytes each) or
  `LB_MASTER_KEY_FILE` (one key per line), never both. The first key seals; all of them open, which is how rotation
  works. Rotation steps: (1) put the new key first, keep the old one after it, restart; (2) run
  `livesearch-bridge rotate-keys` (re-seals in batches, one audit row per batch; a row lost to a concurrent change is
  counted as a conflict, not as done); (3) the command ends with a full scan against the first key only and says the keys are
  sealed under it only when nothing remains (otherwise it exits `1` and says to keep the old key); (4) make sure every
  running server was restarted with the new key first (a server still on the old key seals new credentials with it;
  run `rotate-keys` again if one did); (5) only then drop the old key and restart. Startup fails if a stored record names a `kid` no configured key has.

### Device tokens (P3-05)

- Format `lbt_{prefix}_{secret}`: `prefix` is 8 random base32 characters (public, unique, shown in lists),
  `secret` is 32 random bytes in base64url. Shown once at creation.
- Stored: the prefix and SHA-256 of the whole token (a slow hash adds nothing for 256-bit random secrets). Lookup by
  prefix, then a constant-time comparison of the digests.
- Each token has a name, an expiry (default 90 days, at most 365), a last-used time (written at most once a minute),
  and can be revoked; an owner or admin can revoke all of a user's. At most 20 live tokens per user.
- A token has a scope (ADR-0014): `mcp` for `/mcp/*`, `admin` for `/admin/*`; the middleware requires the scope of the
  surface, and an admin token needs a user who is still an owner or admin. Only owners and admins create tokens.
  `admin init` prints one token of each scope.
- Failed authentications are counted per client address; above the threshold a failing request gets `429` with
  `Retry-After`, but a valid token is always checked first and always accepted, so a flood cannot lock a user out.

### HTTP surface (P3-06 to P3-12)

- `POST /mcp/{workspace}`: Streamable HTTP, stateless (ADR-0005), both protocol eras; `GET` and `DELETE` answer `405`.
  `Authorization: Bearer lbt_…` is required, also for pass-through workspaces. A request may carry a JSON-RPC batch of
  at most 10 messages (more: `400` with our own message, nothing runs); each `tools/call` in it is charged to the rate
  limits (below).
- `GET /healthz` (process alive) and `GET /readyz` (storage reachable, schema current, and the stored keys actually
  open: one sealed value per key id is decrypted, a value in no known format counts as not ready; `503` with
  `{"status":"unavailable","reason":"storage"|"schema"|"keys"}`, the key check cached for 60 s).
- `/admin/v1/*`: JSON REST for users, tokens, credentials, scopes, workspaces, grants and audit; needs an admin-scope
  token of an owner or admin. Every change writes its audit row in the same transaction, before the change; that
  includes credential status changes (the row records the check result and is written after the probe, which is a read),
  key rotation (one row per batch of re-seals), audit purges and `admin init` (one atomic batch for the owner,
  workspace, grant, tokens and their rows).
  OpenAPI document at `/admin/v1/openapi.json`, also committed as `docs/reference/admin-api.openapi.json`.
- No CORS headers by default. A request with an `Origin` not in `LB_SERVE_ALLOWED_ORIGINS` gets `403`. The `Host`
  must be in `LB_SERVE_ALLOWED_HOSTS` (default: `localhost`, `127.0.0.1`, `[::1]` with the port), against DNS
  rebinding; `/healthz` alone ignores the Host check so a container healthcheck works behind any public name. Bodies over 1 MiB get `413`. Every response carries `X-Request-Id` and `X-Content-Type-Options: nosniff`; responses under `/mcp/` and
  `/admin/` also carry `Cache-Control: no-store` (a created token is shown once). One access-log line per request on
  stderr, without query strings, tokens or bodies.
- Pass-through headers (P3-12): `LB-Api-Key`, `LB-Environment-Id`, `LB-Environment`, `LB-Api`, `LB-Website-Code`,
  `LB-Store-Code`, `LB-Store-View-Code`, `LB-Customer-Group`. Validated like configuration; the key is held only for
  the request, wrapped in `Secret`; never stored, logged or audited (the audit row has the key fingerprint's first 8
  characters only).

### Configuration of `serve`

| Variable | Default |
|---|---|
| `LB_SERVE_HOST` | `127.0.0.1` |
| `LB_SERVE_PORT` | `8787` |
| `LB_DB_PATH` | `./livesearch-bridge.db` |
| `LB_MASTER_KEY` / `LB_MASTER_KEY_FILE` | required |
| `LB_SERVE_ALLOWED_HOSTS` | loopback names with the port |
| `LB_SERVE_ALLOWED_ORIGINS` | none |
| `LB_TRUST_PROXY` | `false`; `true` takes the client address from the last `X-Forwarded-For` hop, when it is a valid IP address (else the connection address). Never set it without a proxy in front that sets the header. IPv6 clients count by their /64. |
| `LB_AUDIT_RETENTION_DAYS` | `90` |
| `LB_RATE_LIMIT_PER_MINUTE` | `120` MCP requests per minute per token; per user twice that |
| `LB_CREDENTIAL_RATE_LIMIT_PER_MINUTE` | `600` upstream requests per minute per credential |
| `LB_CALL_BUDGET` | `100`, the core hard limit: the server ceiling on one tool call's upstream requests. The variable can only lower it. Workspaces default to 20 and can be set up to the ceiling, never above it (the admin API refuses more than 100 too). |
| `LB_LOG_LEVEL`, `LB_CONCURRENCY`, `LB_CACHE` | as on stdio |

Unknown `LB_*` variables fail startup, as on stdio.

### Limits and audit (P3-07, P3-08)

- A `RateLimiter` interface (`take(key, cost, now)` and `takeAll(keys, cost, now)`, which debits every bucket or none
  → allowed or retry-after seconds), in-memory token buckets in phase 3, keys `token:{id}`, `user:{id}`,
  `credential:{id}`. Each key class has its own bounded map (10 000 buckets), so churn in one class never evicts
  another's buckets. Phase 4 supplies a Workers implementation.
- Rate accounting is per `tools/call`, not per HTTP request: a request costs one unit, or one per `tools/call` it
  carries when that is more. The token and user buckets are debited together, so a refusal by one never leaves the
  other charged. A batch is capped at 10 messages (`400` before any tool runs): a JSON-RPC error per extra item would
  still make the server parse and answer each of them, while one clear refusal costs one parse.
- Daily upstream quota per workspace, counted in storage by UTC day and taken atomically (`takeUsage`: one statement
  adds to the counter only if the total stays within the quota), so concurrent calls never overshoot it. `whoami`
  reports budget, quota and use; in tenant mode it shows no key hint (the stored key is shared) but keeps the
  environment id and store codes, which members need to reason about scopes.
- A pass-through attempt is also charged to one per-user bucket of class `credential`
  (`credential:user:{id}`), so cycling keys does not mint fresh buckets. The per-credential concurrency pool is
  bounded (10 000 limiters, least recently used first, never one with running or queued work).
- Client address: with `LB_TRUST_PROXY`, the last `X-Forwarded-For` hop if it is an IPv4 or IPv6 address (parsed
  without `node:net`), else the connection address. Throttles and rate limits key IPv6 addresses by their /64.
- The credential limit and the quota are charged where every upstream attempt passes with its credential id known (the
  per-credential limiter of the client), not around `fetch`: a pass-through key is limited by its fingerprint.
- `429` answers carry `Retry-After`. A quota or rate refusal inside MCP is a tool error, not an HTTP error, so the
  client sees the reason.
- Audit rows: time, request id, user, device token, workspace, scope names, tool or admin action, argument **names**,
  upstream requests, duration, outcome code. Never argument values, keys or upstream text. Purged after the retention.

## Consequences

- One SQL implementation serves both hosts; only the driver differs.
- Device tokens are a stopgap until OAuth (phase 6), and stay for scripts.
- The audit log can tell who asked what kind of question, not the question itself.
