# ADR-0019: OAuth 2.1 authorization server for MCP clients

- Status: Accepted (2026-12-17)
- Date: 2026-12-17

## Context

Device tokens (ADR-0015) need a person to paste a secret into a client configuration. claude.ai on the web, the Claude
mobile apps and several IDE clients cannot do that: they connect to a remote MCP server only through the MCP
authorization flow (OAuth 2.1 with PKCE, RFC 9728 protected resource metadata, RFC 8414 authorization server metadata,
RFC 8707 resource indicators, and client registration by a client ID metadata document (CIMD) or RFC 7591 dynamic
registration (DCR)). Phase 5 gave the server sign-in, sessions, CSRF and a panel (ADR-0017). This ADR adds an
authorization server on the same origin that issues tokens for exactly one workspace.

The owner decided on 2026-12-17:

1. CIMD documents are fetched only from hosts the operator lists (`LB_OAUTH_CLIENT_METADATA_HOSTS`). An empty list
   turns CIMD off. `*` allows any host and is documented as a server-side request forgery risk on Node. **This amends
   hard rule 7.**
2. OAuth is opt-in (`LB_OAUTH=on`). It is off by default and needs the panel's settings (`LB_PUBLIC_URL` and a sign-in
   method).
3. Tokens are opaque and stored as SHA-256. An access token lives 1 hour. A refresh token rotates on every use, with
   reuse detection. A connection expires after 30 days idle and 90 days absolute.
4. A connection to the same client and workspace replaces the old one. A user may hold at most 10 connections, and an
   11th is refused on the consent page.

## Decision

### Where it lives

- The issuer is the origin of `LB_PUBLIC_URL`, without a path or a trailing slash. Every OAuth route is on that
  origin. `LB_OAUTH=on` without the panel settings fails startup and names the missing setting. Both hosts use the
  same names.
- When OAuth is off, none of the routes below exist. They answer 404, as an unknown path does.
- OAuth tokens reach `/mcp/{workspace}` only, never `/admin/v1/*` or the panel. Device tokens keep working.

### Routes

| Route | Auth | What |
|---|---|---|
| `GET /.well-known/oauth-authorization-server` | none | RFC 8414 metadata: `issuer`, `authorization_endpoint` (`/oauth/authorize`), `token_endpoint` (`/oauth/token`), `revocation_endpoint` (`/oauth/revoke`), `registration_endpoint` (`/oauth/register`, only while DCR is on), `response_types_supported: ["code"]`, `grant_types_supported: ["authorization_code","refresh_token"]`, `code_challenge_methods_supported: ["S256"]`, `token_endpoint_auth_methods_supported: ["none","client_secret_basic","client_secret_post"]`, `scopes_supported: ["mcp"]`, `authorization_response_iss_parameter_supported: true`, `client_id_metadata_document_supported` (true when at least one host is listed). |
| `GET /.well-known/oauth-protected-resource/mcp/{workspace}` | none | RFC 9728: `resource` = `{issuer}/mcp/{workspace}`, `authorization_servers: [issuer]`, `scopes_supported: ["mcp"]`, `bearer_methods_supported: ["header"]`. It answers the same way for any syntactically valid name, so it cannot be used to find out which workspaces exist (T18). An invalid name gets a 404. |
| `GET /oauth/authorize` | panel session | Validates the request, sends a person with no session to sign in, and shows the consent page. |
| `POST /oauth/authorize` | panel session + CSRF | Allow or deny. |
| `POST /oauth/token` | client | `authorization_code` and `refresh_token` grants. |
| `POST /oauth/revoke` | client | RFC 7009. Always 200. |
| `POST /oauth/register` | none | RFC 7591 DCR, only while the owner's switch is on. |

`/mcp/*` answers 401 with
`WWW-Authenticate: Bearer resource_metadata="{issuer}/.well-known/oauth-protected-resource/mcp/{workspace}", scope="mcp"`
while OAuth is on. It adds `error="invalid_token"` when a token was presented and refused. With OAuth off, the header
stays `Bearer`.

The CORS rule of T16 changes for the anonymous OAuth endpoints only. Browser-based clients (claude.ai on the web)
read the two metadata documents and call `/oauth/token`, `/oauth/revoke` and `/oauth/register` from their own origin.
Those five paths answer any `Origin` with `Access-Control-Allow-Origin: *`, with no credentials allowed, and answer
`OPTIONS` preflights. Every other path keeps the T16 rule: no CORS header, and a foreign `Origin` gets a 403.

### Clients

A client is identified in one of three ways:

- **CIMD**: the `client_id` is an `https:` URL whose host is exactly a listed host (or `*` is listed).
  - The URL has no credentials, no fragment, a path other than `/`, and at most 512 characters.
  - The document is fetched through `outbound.ts` with no redirect followed, a 5 s timeout and a 64 KiB cap, and must be
    JSON. It must say:
    - `client_id`: equal to the URL;
    - `redirect_uris`: 1 to 10 entries;
    - `client_name`: optional, at most 100 characters;
    - `token_endpoint_auth_method`: absent or `none`.
  - Fetched documents are cached per process or isolate for 5 minutes, at most 500 of them.
  - The fetch happens only at `/oauth/authorize`, after the person has a panel session, so an anonymous request never
    makes the server fetch anything.
- **DCR**: `client_id` `lbc_{22 base64url}`, issued by `/oauth/register` while the switch (setting
  `oauth.dcr`, default off, changed by an owner in the panel or the admin API) is on.
  - The body is JSON, at most 16 KiB: `redirect_uris` (1 to 10), `client_name` (at most 100), `grant_types` (a subset
    of the two supported), `response_types` (`code`), `token_endpoint_auth_method` (`none`, the default, or
    `client_secret_basic` / `client_secret_post`). Unknown fields are ignored, as RFC 7591 asks.
  - A confidential client gets a 32-byte secret, stored as SHA-256 and shown once.
  - At most 1 000 registered clients. A client never used for a connection is purged 24 hours after registration.
- **Redirect URIs** are compared as exact strings, except for loopback. An `http:` redirect to `127.0.0.1`, `[::1]` or
  `localhost` matches whatever its port (RFC 8252 §7.3). Otherwise a redirect must be `https:`, or a private-use scheme
  in reverse-domain form (it contains a dot, RFC 8252 §7.1). No fragment, no credentials, at most 512 characters.
- Client names and every value from a document are untrusted text. Pages escape them. The consent page also shows the
  `client_id` host (CIMD) or "registered client" (DCR) and the redirect host, which a document cannot pick freely.

### Authorization request (`GET /oauth/authorize`)

- `client_id` and `redirect_uri` are checked first. If either is wrong, the person sees an error page and is never
  redirected.
- Every later error redirects to the client with `error`, `error_description` (our own text), `state` and `iss`.
- Required parameters:
  - `response_type=code`;
  - `code_challenge` (43 to 128 characters of the PKCE alphabet) with `code_challenge_method=S256` (plain is refused);
  - `resource`.
- `resource` must equal `{issuer}/mcp/{name}` for a valid workspace name (a trailing slash is tolerated). This binds the
  request to one workspace. `scope`, if sent, must be `mcp`.
- `state`, if sent, is passed back as is (at most 512 characters).
- Without a session, the browser goes to sign-in with `next` set to the full authorize URL. `safeNext` accepts
  `/oauth/authorize?…` up to 2 048 characters, besides the panel paths.
- Consent needs effective access to the workspace (`resolveAccess` gives at least one tool). A missing workspace and a
  missing grant show the same page ("You have no access to this workspace") and never redirect, so the client cannot
  probe workspace names.
- The consent page names:
  - the client;
  - the redirect host;
  - the workspace;
  - the tools the token would reach (the person's effective tools);
  - whether this replaces an existing connection.

  At 10 live connections, with none being replaced, it refuses and links to "Connected apps". The page sends the ADR-0017
  headers but leaves out `form-action`, because the answer to the POST redirects to the client.
- `POST /oauth/authorize` uses the panel's CSRF layers and checks every parameter again. Allow creates a code; deny
  redirects with `access_denied`.
- An authorization code is 32 random bytes and is stored as SHA-256 with:
  - user, client, workspace;
  - the exact redirect URI and resource;
  - the challenge.

  It lives 2 minutes and is used once.

### Token endpoint

Requests are form-encoded. Answers are JSON with `Cache-Control: no-store`, and errors take the RFC 6749 form
`{error, error_description}` with our own text.

**Client authentication**

- A public client sends `client_id`.
- A confidential DCR client authenticates with HTTP Basic or `client_secret` in the form. The comparison runs in
  constant time on the digests.
- Every failure counts against the failure throttle.

**`authorization_code`**

- The code is deleted, and the delete must remove exactly one row.
- `client_id`, `redirect_uri` and the PKCE verifier (S256) must match. `resource`, when sent, must match.
- The exchange then runs as one guarded batch:
  - revoke the live connection of the same (user, client, workspace);
  - insert the new connection, refused if the user would then hold more than 10;
  - insert an access and a refresh token;
  - write the audit row.
- A code presented a second time is refused (`invalid_grant`), and the connection issued from it is revoked
  (OAuth 2.1 §4.1.3).

**`refresh_token`**

- The refresh token is consumed with a conditional update, so of two parallel uses, one wins.
- The winner gets a new access token and a new refresh token.
- A refresh token that was already rotated:
  - more than 10 seconds after its rotation, is reuse: the whole connection is revoked and audited
    (`oauth.refresh.reused`);
  - within 10 seconds, it is refused with `invalid_grant` and revokes nothing (a client that raced itself).
- A refused or revoked connection gives `invalid_grant`.
- Expiry is checked first: the refresh token expires 30 days after its issue (the idle limit), and the connection 90
  days after its creation (absolute). A refresh never extends the absolute limit.

**Formats**

- Access tokens are `lba_{8 base32}_{43 base64url}`; refresh tokens are `lbr_{8 base32}_{43 base64url}`.
- The server stores only the prefix and the SHA-256, and looks a token up as it looks up device tokens (the
  constant-time digest comparison also runs for an unknown prefix).
- `expires_in` is 3600 and `scope` is `mcp`.

### Using a token

- The bearer middleware of `/mcp/*` takes `lbt_` device tokens with scope `mcp` and `lba_` access tokens. `/admin/v1/*`
  takes device tokens only.
- An access token works when all of these hold:
  - the token is not expired;
  - its connection is live;
  - its user is enabled;
  - the workspace in the URL is its connection's workspace.

  A token presented on another workspace gets the generic 401, with `error="invalid_token"` (P6-02).
- The principal is `{ user, via: 'oauth', connection }`.
  - Rate limits are keyed `connection:{id}` together with `user:{id}`.
  - The audit row carries the connection id in a new nullable `connection_id` column; `token_id` stays null.
  - The connection's `last_used_at` is written at most once a minute.
- What the token reaches is decided per request by the access model, exactly as for a device token. Losing the grant,
  disabling the workspace or disabling the user cuts it off at once. A role change does not revoke connections,
  because `mcp` access never depended on the role.

### Connections ("devices", P6-04, P6-05, P6-07)

- A connection is one row per (user, client, workspace), holding:
  - the client name at consent time;
  - `created_at`, `last_used_at`, `expires_at` (creation + 90 days);
  - `revoked_at`, with a reason code.
- At most 10 live connections per user, checked inside the insert.
- Revocation:
  - a person revokes their own connections in the panel ("Connected apps");
  - owners and admins revoke anyone's, with the owner boundary of ADR-0014: an admin cannot touch an owner's or another
    admin's;
  - `/oauth/revoke` revokes the connection of the token it is given;
  - deleting a DCR client revokes its connections;
  - disabling or deleting a user revokes everything the user holds;
  - a reused refresh token revokes its connection.
- Purge: the scheduled job and `serve`'s periodic purge delete expired codes, tokens past expiry, connections revoked
  or expired more than 30 days ago, and unused DCR clients older than 24 hours.

### Abuse controls (P6-06)

These endpoints answer anyone: the metadata documents, `GET /oauth/authorize` without a session, `/oauth/token`,
`/oauth/revoke` and `/oauth/register`.

- The metadata documents are static per configuration and touch no storage.
- `GET /oauth/authorize` without a session validates in memory and redirects to sign-in: no storage, no fetch.
- `/oauth/token`, `/oauth/revoke` and `/oauth/register` take a unit from the OAuth rate limiter (key `oauth:{address}`)
  before any storage access.
  - On `serve` that limiter is the in-memory limiter. On the Worker it is a new Rate Limiting binding,
    `RATE_LIMIT_OAUTH` (60 a minute), or the Durable Object limiter when that is chosen.
  - Registration also takes `oauth-register:{address}` (10 an hour).
  - Each failure of an unverified client counts against the failure throttle.
  - Past either limit, the answer is 429 with `Retry-After` and nothing is written.
- Bodies of these routes are capped at 16 KiB.
- Refusals: the first failures are audited (`oauth.*.denied` with our reason code), as T46 does for sign-in. The panel's
  audit viewer filters by `oauth.` to give the operator the view of refusals.

### Configuration

| Variable | Default |
|---|---|
| `LB_OAUTH` | `off` (`on` or `off`) |
| `LB_OAUTH_CLIENT_METADATA_HOSTS` | empty: CIMD off. A comma-separated list of exact host names (lower case, an optional port), or `*`. |

The DCR switch is stored in the database (`settings`, key `oauth.dcr`). Only an owner changes it, with a recent
sign-in, and the change is audited.

### Storage (migration 8)

New tables:

- `oauth_clients`: `id` (the CIMD URL or `lbc_…`), `kind` (`cimd` or `dcr`), `name`, `redirect_uris` (JSON),
  `auth_method`, `secret_hash`, `created_at`, `updated_at`, `last_used_at`. A CIMD row is upserted when consent is
  given, so the token endpoint never fetches.
- `oauth_codes`: `hash` PK, `client_id`, `user_id`, `workspace_id`, `redirect_uri`, `resource`, `challenge`,
  `created_at`, `expires_at`.
- `oauth_connections`: `id`, `user_id`, `client_id`, `workspace_id`, `client_name`, `created_at`, `last_used_at`,
  `expires_at`, `revoked_at`, `revoked_reason`, `code_hash` (to revoke on code reuse).
- `oauth_tokens`: `id`, `connection_id`, `kind` (`access` or `refresh`), `prefix` UNIQUE, `hash`, `created_at`,
  `expires_at`, `rotated_at` (refresh), `revoked_at`.

Changes to existing tables: `audit.connection_id` is added, and foreign keys cascade from users, workspaces, clients
and connections. The transfer bundle carries none of these tables: a moved server makes clients connect again, as it
does for sessions.

## Amendments

These were recorded while building the phase, before release.

### Storage

- `oauth_tokens` gains a `replaced_by` column. It names the refresh token that won a rotation, in the same way as
  `setup_codes.used_by`. The two inserts of a rotation run only when that claim exists, so exactly one of several
  parallel refreshes inserts anything.
- Connection and client lists page oldest first, by `(created_at, id)` with opaque cursors, like the other admin lists.
- Deleting a client removes its connections and their tokens by cascade, rather than leaving revoked rows behind.
- A CIMD upsert never changes a row's kind, so a metadata document cannot overwrite a registered (DCR) client.

### Client metadata documents

- A failed fetch is cached for 30 seconds, so a broken client cannot cause a fetch per request.
- Grant types the server does not support are dropped from a document instead of failing it. DCR stays strict.
- The `client_id` must already be in its canonical serialised form: the URL parser's `href` must equal the value.
- With `*`, the resolver refuses these hosts, but cannot see what a name resolves to (T51):
  - IP literals and loopback names;
  - single-label names and numeric last labels;
  - the private suffixes `.local`, `.internal`, `.localhost`, `.home.arpa`, `.lan`, `.intranet` and `.corp`.

### Registration

- A DCR `scope`, when sent, must include `mcp`.
- A confidential client may authenticate with either secret method (HTTP Basic or `client_secret_post`).

### Discovery and rate limits

- The authorization server metadata reads the DCR switch, which each process or isolate caches for 30 seconds. A
  change of the switch can take that long to appear in the metadata and at `/oauth/register`.
- The Worker has a second Rate Limiting binding, `RATE_LIMIT_OAUTH_REGISTER`, for registration. A binding's period can
  only be 10 or 60 seconds, so with the bindings the registration limit is 10 per minute per location. `serve` and the
  Durable Object limiter enforce 10 per hour exactly.

### Admin API

- Deleting a client is owner-only. It cuts every user's connections through that client, the owner's included. Admins
  disconnect members one by one, under the owner boundary.
- The client id travels in the query (`DELETE /admin/v1/oauth/clients?id=…`), because a CIMD id is a URL and its `%2F`
  would be decoded before routing.
- The audit API gains a `namePrefix` filter, which the panel uses as `oauth.*`.

## Consequences

- Hard rule 7 gains a fourth allow-list: the CIMD hosts the operator lists.
- The anonymous OAuth endpoints are the first CORS-enabled paths. They carry no cookie and no credential, so `*` is
  safe there. T16 is amended for these paths only.
- New threats T48 to T55 cover these risks:
  - authorization code interception;
  - token audience confusion across workspaces;
  - the redirect URI as an open redirector;
  - CIMD server-side request forgery and spoofed client names;
  - DCR flooding;
  - refresh token theft and replay;
  - consent phishing;
  - anonymous endpoint floods.
- Device tokens stay, for scripts and for clients that take a static header.
