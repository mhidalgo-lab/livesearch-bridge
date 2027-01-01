# Logging inventory

`serve` writes **JSON lines to stderr** and nothing else (stdout is not used by the server). Every line has `ts`
(ISO time), `level` and `msg`; the logger drops lines below `LB_LOG_LEVEL` (default `info`). In the container, stderr is
the container log; under systemd it goes to the journal. The server keeps no log file and ships no log line anywhere;
telemetry (ADR-0023) is separate, off by default and holds names from closed lists, counts and times. The
audit log is a separate thing, stored in the database ([data protection](data-protection.md)).

## What every line goes through

`createLogger` in `packages/core/src/logger.ts` redacts the message and every field before writing, and the sink never
throws into a request:

- field names that look like secrets (`apiKey`, `token`, `authorization`, `password`, `secret`, `signature`,
  `cookie`, `private key`) lose their value;
- text is scrubbed of `Bearer ...` credentials, `name=value` and `name: value` pairs for those same names, JWTs, PEM
  private keys, credentials in URLs, the credentials of an `Authorization` header (after an unknown scheme, what looks like a credential), master keys, bare tokens (`lbt_`,
  `lba_`, `lbr_`), setup codes (`lbs_`), webhook secrets (`whsec_`) and sealed values (`v1.{kid}.{nonce}.{ciphertext}`);
- an `Error` is reduced to its name and a redacted message; depth and array length are bounded;
- the reserved names `ts`, `level` and `msg` cannot be overwritten by a field.

Redaction is the last line of defence, not the first: the code does not pass secrets to the logger in the first place.
Nothing logs a device token or a sealed value; the patterns for them are a second line of defence
(`packages/core/test/output.test.ts`, `packages/http-app/test/isolation.test.ts`), and the tests assert that no log
line of a full run holds a key or token.

## Never logged

Any of these appearing in a log line is a bug.

- Storefront keys (plaintext or sealed), the master key, device tokens (plaintext or hash), the `LB-Api-Key` header.
- Request or response bodies, query strings, tool argument values, search phrases, SKUs, catalog text.
- The `Authorization`, `Cookie` and `LB-*` headers; the `Set-Cookie` values, `state`, `code`, `_csrf` and `next` of the sign-in routes (the access log drops the query string, and form bodies are never logged);
- Anything an identity provider returned: ID tokens, access tokens, email addresses and names, error text. A refused sign-in is an audit row with our own reason code (`not_allowed`, `identity_conflict`, `invalid_token`, ...), not a log line;
- OAuth access and refresh tokens, authorization codes, PKCE verifiers and challenges, `client_secret`, and the query of `/oauth/authorize` (the access log drops it); the text of a fetched client metadata document. A refused OAuth request is an audit row with our own reason code (`oauth.token.denied` with `invalid_grant` reasons such as `resource` or `repeated`, `oauth.register.denied`, `oauth.authorize.denied`, ...), not a log line;
- Setup codes and client secrets; the client IP address (it is used in memory for the failed-login
  throttle only).
- The text of an upstream error message beyond our own error codes; the text of a rejected header value.

## Log lines

| Line (`msg`) | Level | Fields | Written by |
|---|---|---|---|
| `request` | info | `method`, `path` (without query, cut at 200 characters), `status`, `ms`, `requestId` | `http-app/src/app.ts`, one per request, after the answer. This is the only trace of a failed login (`401`, `429`) |
| `unhandled error` | error | `requestId`, `error` (error class name) | `app.ts` |
| `mcp handler error` | warn | `error` (class name) | `mcp.ts` |
| `audit write failed` | error | `requestId`, `error` (class name). The tool call or resource read still succeeds | `mcp.ts` |
| `resource read` | info | `resource` (our own name), `scope` (a configured name), `status`, `errorCode`, `durationMs`, `upstreamRequests`. stdio only; the team server writes an audit row `resource.<name>` instead. Never the URI | `apps/cli/src/stdio.ts` |
| `workspace cannot be served` | error | `requestId`, `workspace`, `error`, `scope` (our scope name): a stored scope is invalid or a key cannot be opened | `mcp.ts` |
| `admin request failed` | error | `requestId`, `error` (class name); only for 5xx answers | `http-app/src/admin/routes.ts` |
| `credential check failed` | error | `error` (class name): the probe code threw, not a refused key | `http-app/src/admin/validate.ts` |
| `tool ok` | debug | `ms`, `requests` (upstream requests used) | `core/src/server.ts` |
| `tool error` | warn | `ms`, `code` (`LB_*`), `error` (name and redacted message: our own text) | `core/src/server.ts` |
| `cache hit` | debug | `ageMs`, `op` (document name), `scope` (name) | `core/src/graphql/client.ts` |
| `upstream response` | debug | `attempt`, `status`, `ms`, `op`, `scope` | `client.ts` |
| `upstream retry` | info | `attempt`, `code`, `delayMs`, `op`, `scope` | `client.ts` |
| `upstream network error` | info | `attempt`, `error` (class name), `op`, `scope` | `client.ts` |
| `sign-in is on` | info | `publicUrl` (the configured origin), `providers` (kinds), `tokenSignIn` | `serve.ts` |
| Sign-in configuration warnings (an allowlist without auto-provisioning, token sign-in on) | warn | none | `serve.ts`, `apps/worker/src/boot.ts` |
| `oauth request failed` | error | `requestId`, `error` (class name) | `http-app/src/oauth/routes.ts` |
| `auth request failed` | error | `requestId`, `error` (class name) | `http-app/src/auth-routes.ts` |
| `serving` | info | `version`, `host`, `port`, `db` (path), `tools`, `allowedHosts`, `trustProxy`, `auditRetentionDays` | `apps/cli/src/serve.ts` |
| `listening on a non-loopback address ...` (two variants) | warn | `host` | `serve.ts` |
| `LB_TEST_ENDPOINT is set ...` | warn | none | `serve.ts` |
| `stored secrets in an unknown format` | warn | `count` | `serve.ts` |
| `audit rows purged` / `audit purge failed` | info / error | `rows`, `retentionDays` / `error` | `serve.ts` |
| `monitor run failed` / `monitor tick failed` / `monitor notifications failed` | error | `monitor` (id), `error` (class name) | `http-app/src/monitors/runner.ts`, the hosts |
| `monitor webhook not delivered` / `monitor webhook failed` | warn | `monitor` (id), `code` (our own) or `error` (class name). Never the URL | `monitors/runner.ts` |
| `monitor tick` | info | `ran`, `paused`, `failed` (counts) | `apps/worker/src/index.ts` |
| `monitor history purge failed` | error | `error` (class name) | `serve.ts` |
| `stale rows purged` / `stale purge failed` | info / error | counts / `error` (class name) | `serve.ts` |
| `task purge failed` | error | `error` (class name) | `serve.ts` |
| `task failed` / `task store failed` | error | `error` (name and redacted message) | `core/src/tasks/tasks.ts` |
| `task not created, running the call now` | warn | `tool`, `error` | `tasks.ts` |
| `admin credential check failed` | error | `error` (class name) | `http-app/src/admin/validate.ts` |
| `admin credential skipped` / `personal scope skipped` | warn | `requestId`, `workspace`, `scope` (admin only), `reason` (our own) | `mcp.ts`, `approvals.ts` |
| `admin panel module failed to load` | error | `error` (class name) | `http-app/src/identity.ts` |
| `auth audit failed` | error | `requestId`, `error` (class name) | `identity.ts` |
| `oauth client registration refused: ...` | warn | `requestId` | `oauth/routes.ts` |
| `telemetry export failed` | warn | `signal`, `reason` (our own or an error name), `droppedSpans`, `droppedLogs` | `core/src/telemetry/otlp.ts` |
| `rate limit binding failed; allowing`, `rate limit object failed; allowing`, `auth failure binding failed; allowing` | warn | `error` (class name), `class` | `apps/worker/src/limiters.ts` |
| `booted` | info | `version`, `plan`, `tools` (count) | `apps/worker/src/boot.ts` |
| `LB_MASTER_KEY_FILE is readable ...` | warn | none | `serve.ts` |
| `shutting down` | info | `signal` | `serve.ts` |

Lines inside a tool call also carry `requestId` (the tool call's own id, shown to the caller in errors), `tool`,
`httpRequestId` (the HTTP `X-Request-Id`) and `workspace` (our workspace name), added by child loggers.

At the default level (`info`) a quiet server writes one `request` line per request and the start-up lines. `debug`
adds the per-call and per-upstream lines; it contains no more sensitive data, only more volume.

## The CLI

`livesearch-bridge admin ...` and `rotate-keys` print results to the terminal, not to a log: output goes to stdout
(`--json` for scripts), diagnostics and the hidden key prompt to stderr. Text from a remote server is stripped of
control characters first (strings, list items and object values alike). A secret is never echoed; a key read with
`--key-stdin` is not printed back, and `admin init` and `tokens create` print a new device token once and never again.
`rotate-keys` writes an audit row per batch and prints counts only.

## Operating advice

- Treat the log as internal, not secret: it holds usernames-free request metadata (paths include workspace names and
  record ids) and request ids. It is enough to correlate a user's report (the `X-Request-Id` in the response, the
  `Reference:` in an internal error) with one line.
- Ship it with the platform's own collector (Docker logging driver, journald). Keep it as long as you keep the audit
  log, or shorter: it has no user identity in it.
- To see who did something, query the audit log (`admin audit list`); to see that something failed or was refused, use
  the `request` line's status.

### OAuth audit actions (ADR-0019)

OAuth events are audit rows (action `auth`), never log lines: `oauth.consent`, `oauth.denied` (the person refused),
`oauth.connect` (a code exchanged for a connection), `oauth.revoke`, `oauth.register`, `oauth.code.reused`,
`oauth.refresh.reused`, `oauth.connection.revoke`, `oauth.client.approve`, `oauth.client.delete`, `oauth.dcr.enable` /
`oauth.dcr.disable`, and the refusals `oauth.authorize.denied` (for example `client_pending`), `oauth.token.denied`,
`oauth.revoke.denied`, `oauth.register.denied` with our own reason code in `outcome`. Refusals of an unverified client
are written only while the address is under the failure throttle, and a signed-in person's authorization refusals only
while that person is under it, so a flood writes at most the throttle's budget. The `target` of a client metadata
document client is its host and the first 12 hex characters of the SHA-256 of its URL (`client.example.com#0a1b2c3d4e5f`),
never the URL; a registered client's is its `lbc_…` id. The panel's audit viewer shows them all with the name filter
`oauth.*`.

### Monitor audit rows (ADR-0022)

Admin actions `monitor.create`, `monitor.update`, `monitor.delete`, `monitor.webhook-secret`, and `monitor.pause` (no
user; the reason is the `outcome`). Each run is a `tool` row named `check_search_queries` with no user or token and the
monitor id as `target`. No phrase, SKU or URL is written.
