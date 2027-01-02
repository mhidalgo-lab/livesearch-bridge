# Architecture

## Deployment modes

| Mode | Host | Credentials | Phase |
|---|---|---|---|
| A. stdio, environment | `livesearch-bridge` (installed) started by the MCP client | `LB_*` variables of the client config | 1 |
| B. stdio, YAML | same, with `LB_CONFIG=path.yaml` | YAML with named scopes; keys as `${ENV}` references | 1 |
| C. serve | `livesearch-bridge serve` (Node, Docker) for a team | encrypted in SQLite; device tokens, OAuth 2.1 (`LB_OAUTH=on`, ADR-0019) | 3, 6 |
| D. Worker | Cloudflare Worker | encrypted in D1; device tokens, OAuth 2.1 (`LB_OAUTH=on`, ADR-0019) | 4, 6 |
| E. pass-through | C or D without stored credentials | each request brings its own storefront key | 3–4 |

## Request flow (one tool call)

```
MCP client ─ tools/call ─▶ McpServer (SDK v2)          packages/core/src/server.ts
                              │ parseInput (zod) → LB_INPUT_INVALID with a hint, never echoing the value
                              ▼
                          contextFor(request) ──▶ frozen ToolContext   (host: apps/cli/src/stdio.ts)
                              │  requestId, clock, random, logger, budget, limits, scopes, services
                              ▼
                          tool handler                packages/core/src/tools/**
                              │ resolve scope (+ customer group) → typed variables
                              ▼
                          queryLiveSearch             packages/core/src/graphql/client.ts
                              │ budget.take() · limiter per credential · timeout · retries (429/5xx)
                              │ outboundFetch → fixed endpoint, redirect: manual, byte cap
                              │ errors[] → LbError / warnings; valueCompletion → warnings
                              ▼
                          normalize → shapeResult     packages/core/src/livesearch/normalize.ts, output/**
                              │ summary + notes (ours) · <untrusted-data> blocks (theirs) · structuredContent
                              ▼
                          CallToolResult  (errors: isError + "LB_CODE: message" + _meta)
```

## Request flow in `serve` (mode C)

```
HTTP ─ POST /mcp/{workspace} ─▶ Hono app                        packages/http-app/src/app.ts
                                  │ request id → client address → access log → Host/Origin checks → 1 MiB body cap
                                  │ bearer auth (verify first; the failure throttle only counts failures)  → principal
                                  ▼
                              mcp.ts                              packages/http-app/src/mcp.ts
                                  │ rate limit per token and per user (429 + Retry-After)
                                  │ storage.loadAccess (one round trip) → resolveAccess → 404 LB_NOT_FOUND if nothing remains
                                  │   scopes = (workspace ∩ grant) ∪ the caller's own personal scopes (ADR-0018; workspace name wins)
                                  │ stored: buildScopes (opens keys with the ring; personal keys under kind member-scope, credential id member:{id})  ·  pass-through: scope from LB-* headers
                                  │ per-request state travels in authInfo.extra
                                  ▼
                              createMcpHandler (SDK v2, stateless, both eras) → factory → buildMcpServer(access.tools)
                                  │ per tool call: contextFor(state) → frozen ToolContext (tenant info, effective budget,
                                  │ services = shared fetch + response cache + tenantLimiters)
                                  ▼
                              core tool handler → queryLiveSearch
                                  │ limiters.for(credentialId).run(attempt)   ← tenantLimiters (tenant.ts):
                                  │   daily workspace quota (storage) · credential rate limit · addUsage · then the
                                  │   shared per-credential concurrency limiter
                                  ▼
                              onToolCall → recordToolCall: audit row (argument names only) + usage + tool_usage, one batch
```

The credential rate limit and the quota are charged in the limiter wrapper because that is the one place every upstream
attempt passes through with its credential id known; a refusal is an `LbError` and reaches the agent as a tool error
(`LB_UPSTREAM_RATE_LIMITED`, `LB_BUDGET_EXHAUSTED`), not an HTTP error. Transport problems use JSON bodies
`{ "error": { "code", "message" } }` with `LB_NOT_FOUND` / `LB_INPUT_INVALID` / `LB_INTERNAL` where those fit and short
lower-case codes (`unauthorized`, `forbidden`, `rate_limited`, `payload_too_large`, ...) otherwise.

Isolation between users, workspaces, credentials and cache entries is tested as a generated matrix
(`packages/http-app/test/isolation*.test.ts`, [testing](dev/testing.md)); secrets, logs and stored data are inventoried in
[docs/security/](security/README.md), and how to run the server in [self-hosting](guide/self-hosting.md).

## Sign-in and the panel (`serve` and the Worker, ADR-0017)

Two kinds of caller, two doors. Agents and scripts use a device token on `/mcp/*` and `/admin/v1/*`. People use a
browser session on `/auth/*` and `/admin/*` (the panel). They share storage, roles and the audit log, and nothing else.

```
browser ─ GET /auth/login/{provider} ─▶ startLogin: login_transactions row (state hash, binding hash, PKCE verifier +
                                         nonce sealed with the key ring), `__Host-lb_login` cookie ─▶ 303 to the provider
provider ─ GET /auth/callback/{provider}?code&state ─▶ finishLogin: delete the row (exactly one), check the binding
                                         cookie, exchange the code (PKCE), verify the ID token (jose), decideLogin
                                         (bound identity | bind by email | provision | deny) ─▶ session row (only the
                                         SHA-256 of the cookie secret) + `__Host-lb_session` cookie ─▶ 303 to `next`
browser ─ /admin/** ─▶ session middleware: load session, check idle and absolute expiry, re-read the user (disabled
                       users are out), set `principal` {via: 'session'} and the panel context; for unsafe methods
                       require `_csrf` + Origin == public origin + Sec-Fetch-Site same-origin
panel   ─ callAdminApi(c, 'GET', '/users') ─▶ the admin app, in process, with the session principal (no HTTP hop,
                       no cookie on `/admin/v1`); the same role checks, validation and audit rows as a device token,
                       plus `LB_ADMIN_REAUTH_REQUIRED` when a sensitive action needs a sign-in from the last 10 minutes
```

Outbound requests of sign-in go through `outbound.ts` with a per-configuration allow-list (the provider hosts, fixed
when the configuration is loaded), no redirects and a byte cap. The panel's own pages come from `packages/admin-ui`
through `AppDeps.panel`; sign-in pages use the minimal built-in renderer unless the host passes `authPages`.

## OAuth for MCP clients (`serve` and the Worker, ADR-0019)

With `LB_OAUTH=on` the same origin is an OAuth 2.1 authorization server whose resources are the workspace URLs.

```
client ─ POST /mcp/{ws} (no token) ─▶ 401 WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource/mcp/{ws}"
client ─ GET /.well-known/oauth-protected-resource/mcp/{ws} ─▶ { resource, authorization_servers: [issuer] }  (same for any valid name)
client ─ GET /.well-known/oauth-authorization-server ─▶ endpoints, S256, CIMD flag, registration_endpoint while DCR is on
[DCR] client ─ POST /oauth/register ─▶ limiter oauth + oauth-register → validateRegistration → oauth_clients (cap 1 000)
browser ─ GET /oauth/authorize?client_id&redirect_uri&code_challenge&resource… ─▶ client + redirect checked first (error page)
                       no session → /auth/login?next=/oauth/authorize?… ; with a session: CIMD fetch (listed hosts only,
                       packages/http-app/src/oauth/runtime.ts) → resource → workspace → effectiveAccess → consent page
browser ─ POST /oauth/authorize (panel CSRF layers) ─▶ oauth_codes row (SHA-256, 2 min; CIMD client upserted) ─▶ 303 redirect_uri?code&state&iss
client ─ POST /oauth/token (authorization_code) ─▶ limiter → client auth → consume code (exactly one row) → PKCE, redirect, resource
                       → exchangeOAuthCode: one batch (replace same client+workspace, cap 10, access + refresh, audit)
client ─ POST /mcp/{ws} Bearer lba_… ─▶ verifyAccessToken (packages/http-app/src/oauth/bearer.ts) → workspace must be the
                       connection's → principal {via: 'oauth', connection} → mcp.ts as for a device token
                       (rate keys connection:{id} + user:{id}; audit.connection_id)
client ─ POST /oauth/token (refresh_token) ─▶ rotateOAuthRefresh (one conditional claim; reuse after 10 s revokes the connection)
```

Protocol logic without storage (PKCE, redirect URIs, resources, CIMD validation and fetch, DCR validation, client
authentication, metadata) is in `packages/auth/src/oauth/`; the routes, the bearer check and the consent page renderer in
`packages/http-app/src/oauth/`; the consent page itself in `packages/admin-ui` (`auth-pages.tsx`); the connected-apps
screens and admin routes beside the other panel screens. The anonymous endpoints are the only paths with CORS
(`Access-Control-Allow-Origin: *`, no credentials). See [the OAuth guide](guide/oauth.md).

## The Worker host (mode D)

The Worker serves the same Hono app as `serve`; only the driver, the limiter and the entry differ (ADR-0016).

| Package | Runtime | Role |
|---|---|---|
| `packages/storage-d1` | web | `SqlDriver` over a D1 binding; `batch` is one D1 batch, which is one transaction |
| `apps/worker` | web | `fetch` entry, `config.ts` (the `LB_*` table of ADR-0016), `plan.ts` (Free and Paid presets), `boot.ts`, `limiters.ts` (the one place the limiter and throttle are chosen), `rate-limiter-do.ts` (the exact limiter's Durable Object), `wrangler.jsonc`. Private, never published. |

```
Request ─▶ createWorker().fetch                               apps/worker/src/index.ts
             │ createBooter: one boot per isolate (single flight); after a failure 503 + Retry-After,
             │ retried after 1 s, 2 s ... at most 60 s
             ▼
           boot()                                             apps/worker/src/boot.ts
             │ loadWorkerConfig → D1 driver → storage.migrate() (the shared runner) → KeyRing
             │ unknownKids (refuse on a key id nobody configured) → createApp(...)
             ▼
           the same app as `serve`: client address = CF-Connecting-IP, any Host unless LB_ALLOWED_HOSTS,
           POST /admin/v1/bootstrap only while LB_BOOTSTRAP_SECRET is set
```

The Worker bundle is built by `wrangler deploy --dry-run` (`pnpm build`) without `nodejs_compat`; the tests run that
bundle in Miniflare ([testing](dev/testing.md)). Rate limits and the failure throttle use the Rate
Limiting bindings (per location, approximate) or, opt in, a SQLite-backed Durable Object (exact; ADR-0016); caches,
pools and the key ring stay per isolate.

## The admin panel (phase 5)

| Package | Runtime | Role |
|---|---|---|
| `packages/admin-ui` | web | Server-rendered Hono JSX panel and the `/auth/*` pages (ADR-0017). Private; the host imports it, it imports nothing but `hono`. |

- The host mounts `createAdminUi(deps)` at `/admin` behind its session middleware and renders `/auth/*` with `authPages`.
  The package sees the host only through `AdminUiDeps`: `panel(c)` (the signed-in context, or undefined), `api(c, ...)`
  (an in-process call to the admin REST API as that person) and the public URL. It holds no storage handle, so every
  read and write has one implementation, the admin API.
- Pages are rendered on the server with Hono's escaping. The escaping lint (`scripts/check-ui-escaping.ts`)
  bans `raw()`, the `html` helpers and `dangerouslySetInnerHTML`. The CSP has no inline script or style and no nonce; assets are one hashed
  stylesheet and one optional script, embedded at build time (`pnpm ui:assets`, checked by `pnpm lint`) and served at
  `/admin/assets/:file` with immutable caching. Every page works without the script.
- Screens add routes with `kit.page` and `kit.form` and an entry in `NAV_ITEMS`; see `packages/admin-ui/README.md`.

## Core modules

| Module | Responsibility |
|---|---|
| `tool.ts`, `registry.ts` | `defineTool`, groups, cost, annotations; registry lints (names, title, secret-like arguments, reserved groups) and selection |
| `server.ts` | `buildMcpServer`: tools (schemas cached, validation done by us), prompts, resources, instructions |
| `prompts.ts`, `completion.ts` | Prompt manifest (each prompt lists the tools it uses and is offered only when all are granted) and `completion/complete` for prompt and resource-template arguments: configuration and cache reads only, never upstream |
| `resources.ts` | Reference resources, `livesearch://scopes` and the scope attribute and category templates (own context and budget per read, envelope for upstream text) |
| `context.ts` | `ToolContext`, limits, budget, shared services |
| `errors.ts` | `LbError`, `LB_*` codes, fault classes, tool and protocol error mapping |
| `outbound.ts` | The only `fetch`: no redirects |
| `graphql/` | `defineDocument`, client with retries and caps, per-credential limiter; `admin-client.ts`, the admin client (see below) |
| `admin/` | The admin credential: key import, RS256 signer, probe (see below) |
| `livesearch/` | endpoints, scope and headers (customer-group hashing), documents, filters (attribute metadata, suggestions), normalisation |
| `output/` | text cleanup, envelope, table/csv/json formats with caps, `shapeResult` |
| `paging.ts` | opaque cursors bound to tool, scope and query |
| `tools/` | the tools, by group, and the shared argument vocabulary |

## Scopes

A scope is one view of the catalog: data space (`environmentId`), environment type, API kind, website, store
(group), store view and customer group, plus a key. The CLI builds one (`default`) from `LB_*` variables, or several
from YAML. Tools take an optional `scope` (configured name) and `customer_group` (overrides the scope's group for one
call). `compare_search_scopes` runs one query in two or three of them.

The scope is a union keyed by API kind (ADR-0013). `catalog-service` and `search` scopes are as above. An `optimizer`
scope is a Commerce Optimizer catalog view: region, tenant id (in the URL path), view id, optional price book and
policies; it has no customer group and no key (public views only). Its host is built by `optimizerEndpoint` from a
closed region list and a validated tenant id. Tools that need a customer group, the category tree or a Catalog
Service-only query refuse such a scope with `LB_INPUT_INVALID` ("not available for this API kind"); `search_products`,
`get_facets`, `get_product`, `get_product_variants`, `list_search_attributes` and `whoami` run on it.

## The admin read tier (phase 7, ADR-0020)

The `admin` group reads the Live Search admin GraphQL with a second credential, the Services Connector key pair, kept
apart from the storefront key at every layer:

```
admin tool ─▶ queryAdmin ─▶ admin client (graphql/admin-client.ts)
                              │  accepts only documents defined with api 'admin', and only queries (checked again before sending)
                              │  scope.admin: API key + private key (both Secret); never the storefront apiKey
                              ├─ signer: RS256 JWT { iat, exp = iat + 300 } with WebCrypto; non-extractable CryptoKey and
                              │          signed token cached per credential in SharedServices until 60 s before exp
                              ├─ headers: x-api-key, x-gw-signature, Magento-Environment-Id (from the scope's configuration,
                              │          never an argument), the three store codes
                              └─ outbound.ts ─▶ the fixed endpoint of the credential's gateway (commerce.adobe.io or
                                                commerce-beta.adobe.io), same budget, retries, limiter (own id) and caps
```

Tools are offered only when the group is on and a scope has an admin credential; composite diagnostics read admin data
only under the same rule. HTTP 403 is opaque upstream, so it maps to `LB_UPSTREAM_FORBIDDEN` with a hint listing the
usual causes; field errors on HTTP 200 (`Unknown environment`, `Authorization failed`) get our own explanation. On the
team server the key pair is a sealed credential of kind `admin-key-pair`, managed by owners only and attached to a stored
scope; pass-through workspaces and personal scopes never carry one. Admin prompts are listed only to callers who hold the
admin tools they use. Guide: [admin tools](guide/admin-tools.md).

## The write pipeline (phase 8, ADR-0021)

A write tool cannot write. It plans a change; the pipeline stores it, asks a person, and applies it:

```
write tool (defineWriteTool) ─▶ plan: readTarget → before, after, hash of the whole list
        │ dry_run stops here
        ▼
ChangeStore.create  (pending, 30 minutes)
        │
        ├─ client with elicitation ─▶ input request with the full diff, bound to the change by a nonce
        └─ team server             ─▶ /admin/changes/{id}: browser session, recent sign-in, CSRF
        ▼
applyChange ─▶ ChangeStore.claim   one atomic step: pending → applying, expiry, hourly limit, lock on the list, audit row
            ─▶ read again          another hash than at the proposal: LB_CONFLICT, nothing sent
            ─▶ mutateAdmin         one mutation, one attempt, needs the ticket of this claim
            ─▶ read back           applied, failed or unknown
```

The host decides whether writes exist by putting a `WriteHost` in the `ToolContext`: who asks, the workspace's policy,
the hourly limit, the store and, on the team server, the address of the approval page. On stdio the store is a local SQLite
file; on `serve` and the Worker it is the `changes` table. `undo_change` proposes the opposite of an applied change
through the same steps. Guide: [writes](guide/writes.md).

## Telemetry (ADR-0023)

Off unless `LB_OTLP_ENDPOINT` is set. Core has a small `Telemetry` interface (`telemetry/telemetry.ts`) reached through
`SharedServices` and, per tool call, `ToolContext`; the MCP server opens and ends the call, the upstream client records
each attempt and cache hit. The OTLP/HTTP JSON exporter (`telemetry/otlp.ts`) is web-runtime code every host uses: timers
on Node, `waitUntil` on the Worker. Guide: [telemetry](guide/telemetry.md).

## What later phases add without touching core

`serve` and the Worker provide another `contextFor` (per-user scopes from storage, per-tenant budgets), an HTTP
transport, auth and storage packages.
