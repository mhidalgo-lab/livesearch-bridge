# ADR-0017: Identity, browser sessions and the admin panel

- Status: Accepted (2026-12-16)
- Date: 2026-12-16

## Context

Phase 5 adds a browser panel to the team server (`serve` and the Worker): people sign in with an identity provider,
manage the server, read the audit log and usage, connect their clients and, where a workspace allows it, bring their
own storefront keys. ADR-0014 defines users, roles, workspaces and grants. ADR-0015 and ADR-0016 define device tokens,
the admin API and the two hosts. This ADR adds what a browser needs: sign-in, sessions, CSRF and re-authentication, the
panel, and the outbound hosts that sign-in has to reach. The owner made four decisions on 2026-12-16:

1. Sign-in flows are our own code on `jose` (pinned) for JWT and JWKS verification. No OAuth client framework is used.
2. Provider settings come from configuration only (environment variables, Worker secrets). The panel shows them
   read-only.
3. Signing in with an admin device token is available, but off by default (`LB_PANEL_TOKEN_SIGNIN=on`).
4. Members bring personal scopes with their own keys. ADR-0018 covers this.

## Decision

### Providers (P5-01)

| Provider | Flow | Hosts reached |
|---|---|---|
| Google | OIDC authorization code + PKCE S256, nonce; ID token verified with Google's JWKS | `accounts.google.com`, `oauth2.googleapis.com`, `www.googleapis.com` |
| GitHub | OAuth authorization code + PKCE; numeric user id as subject; primary **verified** email from `/user/emails` | `github.com`, `api.github.com` |
| Cloudflare Access | No redirect: the `Cf-Access-Jwt-Assertion` header is verified against the team's certs, `aud` must equal the configured audience tag | `{team}.cloudflareaccess.com`, the team name checked against `^[a-z0-9-]{1,63}$` |
| Generic OIDC | Discovery from `{issuer}/.well-known/openid-configuration`, then as Google | the issuer's host only; every discovered endpoint must be `https:` on that host (a loopback `http:` issuer is accepted only together with `LB_TEST_ENDPOINT` semantics: tests) |

- JWT verification takes only asymmetric algorithms (RS*, PS*, ES*, EdDSA). `iss`, `aud`, `exp`, `iat` (with 60 s
  skew) and `nonce` are checked. Every email must be verified and is canonicalised: printable ASCII only, lower case.
  Non-ASCII addresses are refused, because case folding can map them onto someone else's ASCII address.
- Provider access and refresh tokens are dropped as soon as the identity lookup finishes. They are never stored, logged
  or audited (acceptance P5-01).
- All identity traffic goes through `outbound.ts`, with no redirects followed, a timeout and a response-size cap. The
  allowed hosts are fixed when the configuration is loaded and come from the table above. **This amends hard rule 7**:
  the identity hosts above are the third outbound allow-list, after the Live Search endpoints and ADR-0013.
- An identity is the pair (provider id, subject) in the existing `identities` table. Each user has at most one identity
  per provider. The email is never the key.

### Who may sign in (P5-01)

- **Allowlist**: `LB_LOGIN_ALLOW_EMAILS` and `LB_LOGIN_ALLOW_DOMAINS` govern admission: when either is set, binding an
  identity by email and provisioning a user (below) need a match. The owner setup (below) skips it. An identity that
  is already bound to an enabled user keeps signing in, because an admin or a setup code admitted it on purpose; to
  remove someone, disable the user or unbind the identity.
- A sign-in is accepted when the identity is already bound to an enabled user. It is also accepted when the verified
  email equals the email an admin gave a user record that has no identity for this provider yet (and passes the
  allowlist, when one is set): the identity is then bound to that user.
- Auto-provisioning (`LB_LOGIN_AUTO_PROVISION`) is `off` by default. When set to `member`, an allowlisted email with no
  user record gets a new `member` user. It also needs an allowlist to be set; without one, the configuration is
  refused.
- A denial shows the browser one generic page with the request id. The audit row (`auth` / `login.denied`) carries our
  own reason code.

### Owner bootstrap with a setup code (P5-01)

- A setup code is 32 random bytes in base64url (`lbs_…`). It is stored only as its SHA-256, is valid for 30 minutes
  (5 to 120 minutes can be set) and can be used once.
- Ways to create one:
  - `livesearch-bridge admin setup-code [--user <id|email>]` on the local database.
  - `POST /admin/v1/setup-codes` (owner only, admin token). It is also printed by `admin init` and returned by the Worker
    bootstrap.
- Which user it binds:
  - With no user in the database, the code creates the first owner.
  - Otherwise it binds the named owner or admin. With no name given, it binds the only owner without an identity for
    that provider.
- How it is used: `GET /auth/setup` shows a form. The person types the code and picks a provider, and the form is sent
  as a `POST` body. The code therefore never travels in a URL, a log line or a referrer (acceptance P5-01).
  - The code is checked when the form is sent, and **consumed atomically** in the callback, in the same batch that binds
    the identity and writes the audit row.
  - The allowlist does not apply to this binding; the code is the authorization.

### Sessions (P5-02)

- The admin API under `/admin/v1` never reads the cookie. The panel (a Hono app mounted at `/admin`) reaches the API in
  process through `callAdminApi`, which carries the principal of the panel request. `GET /admin/v1/me/sessions` and
  `DELETE /admin/v1/me/sessions/{id}` are for a session of any role and refuse a device token; a member's session
  reaches nothing else on `/admin/v1`. `GET /admin/v1/me` serves both kinds of principal.
- With sign-in configured, the host also accepts the host of `LB_PUBLIC_URL` as a `Host` value.
- Table `sessions`: id, user, SHA-256 of the cookie secret, a CSRF secret, provider, `created_at`, `last_seen_at`
  (written at most once a minute), `auth_at` (last real authentication), `expires_at`, `revoked_at` and `token_id`
  (token sessions only).
- The cookie is `__Host-lb_session` (`Secure; HttpOnly; SameSite=Lax; Path=/`). When `LB_PUBLIC_URL` is plain `http:`
  on a loopback host, it is `lb_session` without `Secure`.
- Timeouts: 30 minutes idle and 12 hours absolute by default (`LB_SESSION_IDLE_MINUTES`, `LB_SESSION_MAX_HOURS`).
- At most 5 live sessions per user: a new session revokes the oldest.
- Disabling a user, changing a user's role (promotion too: the person re-authenticates with the new power), or
  signing out "everywhere" revokes their sessions in the same batch as the change. A rename does not.
- A session that passed its idle timeout is refused, not revoked; it ages out or is evicted by the cap of 5.
- The role is read again on every request, as it is for device tokens.
- Login transactions are kept in table `login_transactions`:
  - Each row holds the SHA-256 of `state`, the provider, the PKCE verifier and nonce sealed with the key ring (kind
    `login`), the `next` path, an optional setup-code hash and the re-authentication user. They expire after 10 minutes.
  - A row is consumed once by a delete that must remove exactly one row.
  - A binding cookie (`__Host-lb_login`) carries a random value whose SHA-256 the row stores (it is not derived from
    `state`, which the provider and the URL also see), so a callback started in another browser fails.
- **CSRF** has three layers, all required for every unsafe method under `/admin` and `/auth` (other than the
  identity-provider callbacks, which are `GET`):
  - a per-session synchronizer token in the form field `_csrf`, compared in constant time;
  - `Origin` equal to the origin of `LB_PUBLIC_URL`;
  - `Sec-Fetch-Site` equal to `same-origin` when the browser sends it (`same-site` is refused too: a sibling
    subdomain is not this application);
  - a form content type (`application/x-www-form-urlencoded` or `multipart/form-data`), so a JSON body never carries
    the token.

  `SameSite=Lax` is a fourth layer, not a substitute.
- **Re-authentication**: these actions need an authentication in the last 10 minutes:
  - creating or revealing a token;
  - creating, changing or deleting a credential;
  - creating an owner or an admin, changing a role, or disabling a user;
  - unbinding an identity;
  - creating a setup code;
  - deleting a workspace.

  Otherwise the panel sends the person through `/auth/reauth`, which runs the provider again (OIDC `prompt=login`,
  `max_age=0`; GitHub and Cloudflare Access start a new sign-in) and accepts only the same identity. The admin API
  answers 403 `LB_ADMIN_REAUTH_REQUIRED` to a session that is not recent; a device token is never asked (holding it is
  the proof).
- **Token sign-in** (`LB_PANEL_TOKEN_SIGNIN=on`): the person pastes an admin-scope device token of an owner or admin into
  a `POST` form. The token is checked like a bearer token, failures count against the authentication throttle, and the
  session records provider `token`. Re-authentication means pasting a token again.
- `Principal` becomes `{ user, via: 'token', token } | { user, via: 'session', session }`. Audit rows gain a nullable
  `session_id` column (migration 5).

### The panel (P5-03 to P5-07)

- `packages/admin-ui`: server-rendered Hono JSX, web runtime, no client framework. Its routes are mounted at `/admin`.
  The admin REST API stays at `/admin/v1`, and the bearer middleware now covers `/admin/v1/*` only. Sign-in routes live
  at `/auth/*`.
- **Every write and read of the panel goes through the in-process admin API**, carrying the session's principal.
  Authorization, validation, the owner boundary and audit rows therefore have one implementation (ADR-0014). The panel
  holds no storage handle of its own for configuration.
- **Members** reach `/admin` too, but only their own screens: "My access", "Connect" and their own tokens and personal
  scopes. The admin API gains `/admin/v1/me/*` routes for these. Members can use them **only with a panel session**,
  never with a device token, so a leaked `mcp` token still cannot mint anything. Through those routes members create
  `mcp`-scope tokens for themselves (amends ADR-0014, which deferred this to the panel).
- **CSP**: `default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; form-action 'self';
  frame-ancestors 'none'; base-uri 'none'; require-trusted-types-for 'script'`. No inline script or style exists, so no
  nonce is needed. This is stricter than the nonce-based policy the P5-03 task names.
  - The sign-in pages that post to a route which redirects to an identity provider leave out `form-action`, because
    Chromium applies it to the redirect.
  - Assets are hashed, same-origin and immutable. No third-party asset is loaded.
- Other headers on every page: `Cache-Control: no-store`, `Referrer-Policy: same-origin`, `X-Frame-Options: DENY`,
  `Cross-Origin-Opener-Policy: same-origin`, `Permissions-Policy` with everything off.
- Every list is paged by keyset with an opaque cursor, so the cost of a page does not grow with the number of rows.
- The layout works on a 360 px wide screen.

### Configuration (both hosts, same names)

| Variable | Default |
|---|---|
| `LB_PUBLIC_URL` | unset. The panel exists only when it is set together with a provider or token sign-in. It is the redirect base and the only `Origin` accepted for panel writes. |
| `LB_GOOGLE_CLIENT_ID`, `LB_GOOGLE_CLIENT_SECRET`, `LB_GOOGLE_HOSTED_DOMAIN` | unset |
| `LB_GITHUB_CLIENT_ID`, `LB_GITHUB_CLIENT_SECRET` | unset |
| `LB_CF_ACCESS_TEAM`, `LB_CF_ACCESS_AUD` | unset |
| `LB_OIDC_ISSUER`, `LB_OIDC_CLIENT_ID`, `LB_OIDC_CLIENT_SECRET`, `LB_OIDC_LABEL` | unset |
| `LB_LOGIN_ALLOW_EMAILS`, `LB_LOGIN_ALLOW_DOMAINS` | unset |
| `LB_LOGIN_AUTO_PROVISION` | `off` (`off` or `member`) |
| `LB_PANEL_TOKEN_SIGNIN` | `off` |
| `LB_SESSION_IDLE_MINUTES`, `LB_SESSION_MAX_HOURS` | `30`, `12` |

- A provider configured only in part fails startup, and the message names the missing setting.
- Client secrets are secrets. On the Worker they are `wrangler secret`. They are never logged or echoed.

## Amendments

Found in the audit before release (migrations 5 to 7 were still unreleased, so migration 5 was edited in place).

- **A token session ends with its token.** `sessions.token_id` (migration 5) names the device token a `token` session was
  minted from. The query that finds a session refuses it when that token is revoked or expired, or when its user is no
  longer an owner or admin; `revokeToken` and `revokeAllTokens` also revoke such sessions in the same batch.
- **Anonymous requests are bounded.** `/auth/callback/:provider`, `/auth/cf-access`, `/auth/token` and `/auth/setup` take a
  unit from the sign-in rate limiter before any storage access, and each refusal of an unverified client counts against
  the failure throttle before an audit row is written. Past either, the answer is a 429 with `Retry-After` and nothing is
  written. Both are the app's existing seams, so the Worker uses its bindings.
- **Re-authentication freshness fails closed.** For OIDC and Google, a re-authentication whose ID token has no `auth_time`,
  or one older than the window, is refused. A Cloudflare Access session records the assertion's `iat` as `auth_at`, and a
  re-authentication needs an assertion issued inside the recent-authentication window. **GitHub's limitation:** GitHub
  reports no authentication time, so a GitHub re-authentication proves only that the person completed an authorization
  just now (GitHub may answer it from its own session without asking for a password). The table above stays as written;
  prefer an OIDC provider where that matters. See T47.
- **The binding cookie survives a bogus callback.** It is dropped only after a callback finished with a valid transaction
  (it expires with the transaction anyway), so a cross-site navigation to a callback with a made-up `state` cannot end a
  sign-in in progress.
- **Loopback cookies have no `__Host-` prefix.** The prefix requires `Secure`, which a plain `http:` loopback URL cannot
  set. That setup is for development only; see T36.
- **Identities move with a database.** The transfer bundle (payload version 2) carries identities, never sessions, login
  transactions or setup codes; a version 1 bundle still imports. The import result gains an `identities` count.
- **Role changes.** A user update revokes sessions and admin tokens only when the role really changes, and the admin API
  passes the role it authorized against (`expectRole`; for a new token `userRole`), so a concurrent promotion is refused
  with a 409 instead of slipping past the check.
- **Housekeeping.** Expired sessions, login transactions and used or expired setup codes, and the daily `usage` rows, are
  purged by the Worker's scheduled job and by `serve`'s periodic purge (usage with the audit retention).

## Consequences

- Hard rule 7 now lists three outbound allow-lists. `docs/security/` and `THREAT_MODEL.md` gain the session, CSRF,
  identity and panel threats.
- `jose` is the only new runtime dependency. It is pinned like every other dependency.
- Phase 6 (OAuth for MCP clients) reuses the sign-in, the sessions and the panel for its consent screen.

## Amendments

- **Re-authentication list, audit follow-up.** A stale session could still mint a durable identity: create a member
  with an email (the next sign-in with that email binds to it), change any user's email, or widen what a user may reach
  through a grant. These now need an authentication in the last 10 minutes as well, for a session (a device token is
  never asked): creating a user with an email, setting, changing or clearing any user's email, creating a grant and
  updating a grant. Creating a member without an email, renaming, and deleting a grant do not.
- **Cost of the person's own list.** `GET /me/grants` reads every grant of the person (at most 50) with one joined
  query, so a request stays far under the 50 queries a Worker on the Free plan may make. The unpaged workspace list
  reads all scope names in one more query. The audit log returns `nextBeforeId` only when a further page exists. The
  users list pages by creation time, then id, with an opaque cursor.

