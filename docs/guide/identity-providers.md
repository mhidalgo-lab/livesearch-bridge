# Sign-in providers

People sign in to the team server's panel in a browser with Google, GitHub, Cloudflare Access or any OpenID Connect
provider. Sign-in is off until you set `LB_PUBLIC_URL` and at least one provider; until then there is no `/auth` and no
`/admin` page, and only device tokens work. It is also what [OAuth](oauth.md) for MCP clients builds on.

The design is in [ADR-0017](../adr/0017-identity-sessions-and-admin-panel.md).

## Before you start

- The server must be reachable at a public `https:` origin (plain `http:` works for `localhost`, `127.0.0.1` and `[::1]`
  only). Set it as `LB_PUBLIC_URL`, for example `https://bridge.example.com`.
- Keep client secrets out of plain configuration. On `serve`, prefer a file with mode 0600 named by
  `LB_GOOGLE_CLIENT_SECRET_FILE`, `LB_GITHUB_CLIENT_SECRET_FILE` or `LB_OIDC_CLIENT_SECRET_FILE` (never the variable and
  the file together). On a Worker, use a secret: `npx wrangler secret put LB_GITHUB_CLIENT_SECRET --name <worker>`.
- A group that is wrong or half set stops the start and names the setting, never its value.

You can turn on several providers; the sign-in page shows a button for each.

## Google

1. In the Google Cloud console, create an OAuth client of type *Web application*.
2. Add the redirect URI `https://bridge.example.com/auth/callback/google`.
3. Set `LB_GOOGLE_CLIENT_ID` and the client secret.
4. For a Google Workspace, set `LB_GOOGLE_HOSTED_DOMAIN=example.com`: only accounts of that domain are accepted.

The server asks for the scopes `openid`, `email` and `profile`.

## GitHub

1. In GitHub, create an **OAuth app** (*Settings, Developer settings*).
2. Set its callback URL to `https://bridge.example.com/auth/callback/github`.
3. Set `LB_GITHUB_CLIENT_ID` and the client secret.

The server asks for `read:user` and `user:email`. It identifies a person by their numeric GitHub id and uses the primary
email only if GitHub marks it verified.

## Cloudflare Access

Access signs people in before the request reaches the server, so there is no redirect URI and no client secret.

1. Create a self-hosted Access application for the server's host name.
2. Set `LB_CF_ACCESS_TEAM` to the team name (`<team>` in `<team>.cloudflareaccess.com`) and `LB_CF_ACCESS_AUD` to the
   application's audience tag.
3. MCP clients cannot pass an Access page. Exclude `/mcp/*` from the application, and with OAuth on also
   `/.well-known/*`, `/oauth/token`, `/oauth/revoke` and `/oauth/register`.

The server verifies the signed assertion header itself; it does not trust the header's presence.

## Any OpenID Connect provider

1. Register a web client at the provider with the redirect URI `https://bridge.example.com/auth/callback/oidc`.
2. Set `LB_OIDC_ISSUER` to the issuer URL (`https:`), `LB_OIDC_CLIENT_ID`, and the client secret.
3. Set `LB_OIDC_LABEL` to the text of the button, if "Single sign-on" does not suit.

The issuer must publish `/.well-known/openid-configuration`, and every endpoint in it must be on the issuer's own host.

## The first owner

Link the first owner to a provider account with a one-time **setup code**, made where the database is:

```sh
livesearch-bridge admin setup-code                       # the only owner, or the first owner of an empty database
livesearch-bridge admin setup-code --user ada@example.com --minutes 10
```

The code (`lbs_...`) is printed once, works once and expires (30 minutes by default, 5 to 120). Open `/auth/setup` on
the server, type the code, choose a provider and sign in with the account to bind. The code goes in a form body, never
in a URL. `POST /admin/v1/setup-codes` does the same remotely (owner, admin token). Other people sign in when an admin
created their user with the same email as their provider account (and it passes `LB_LOGIN_ALLOW_*`), or with
`LB_LOGIN_AUTO_PROVISION=member`.

![The sign-in page with one provider](img/admin/sign-in.png)

With `LB_PANEL_TOKEN_SIGNIN=on` the page also has a form for an admin-scope device token (for a team without a provider
yet; the token is typed into a password field and posted in the body):

![The sign-in page with token sign-in on](img/admin/sign-in-token.png)

The setup page, where the first owner types the code and chooses the provider to bind:

![The first-owner setup page](img/admin/setup.png)

## Who may sign in

A sign-in is accepted in three cases:

- The account is already linked to an enabled user.
- Its verified email equals the email of a user an administrator created, who has no account of this provider yet. The
  two are then linked.
- `LB_LOGIN_AUTO_PROVISION=member` is set and the email is on an allowlist: a new `member` is created.

`LB_LOGIN_ALLOW_EMAILS` and `LB_LOGIN_ALLOW_DOMAINS` limit the last two. They do not sign anybody out: to stop a person
who is already linked, disable the user. A setup code skips the allowlist, because the code is the permission.

Signing in gives no access to tools. A new member sees an empty *My access* page until they get a
[grant](access-model.md). A refused sign-in shows one general page with a request id; the reason is in the audit log
under `login.denied`.

## Sessions

Sessions end after 30 minutes idle or 12 hours, when the user is disabled or their role changes, on sign out, or from
the API: `GET /admin/v1/users/{id}/sessions`, `DELETE /admin/v1/sessions/{id}`, and `identities` likewise. A person
sees and ends their own with `/admin/v1/me/sessions` (a panel session of any role; a device token is refused).
Sensitive actions (creating tokens, changing credentials, roles, disabling users, setup codes, deleting workspaces)
need a sign-in from the last 10 minutes: the API answers `403 LB_ADMIN_REAUTH_REQUIRED` and the panel sends the
person through `/auth/reauth`. A device token is not asked: holding it is the proof.

## Settings

| Variable | Default | Meaning |
|---|---|---|
| `LB_PUBLIC_URL` | unset | The origin browsers use, such as `https://bridge.example.com` (`http:` only for `localhost`, `127.0.0.1` or `[::1]`). Redirect URIs are `{LB_PUBLIC_URL}/auth/callback/{provider}`; it is the only `Origin` accepted for panel writes. On `serve` its host is added to the accepted `Host` values. |
| `LB_GOOGLE_CLIENT_ID`, `LB_GOOGLE_CLIENT_SECRET` | unset | Google (OIDC with PKCE). Callback `/auth/callback/google`. |
| `LB_GOOGLE_HOSTED_DOMAIN` | unset | Only accounts of this Google Workspace domain (the `hd` claim is checked, not only sent). |
| `LB_GITHUB_CLIENT_ID`, `LB_GITHUB_CLIENT_SECRET` | unset | GitHub (OAuth app). The signed-in person is the numeric GitHub user id; the primary verified email is used to match a user. Callback `/auth/callback/github`. |
| `LB_CF_ACCESS_TEAM`, `LB_CF_ACCESS_AUD` | unset | Cloudflare Access in front of the server: the signed assertion header is verified against `{team}.cloudflareaccess.com`. Both are needed. |
| `LB_OIDC_ISSUER`, `LB_OIDC_CLIENT_ID`, `LB_OIDC_CLIENT_SECRET`, `LB_OIDC_LABEL` | unset | One generic OpenID Connect provider (discovery from the issuer, `https:` only). The label is the button text (default "Single sign-on"). Callback `/auth/callback/oidc`. |
| `LB_LOGIN_ALLOW_EMAILS`, `LB_LOGIN_ALLOW_DOMAINS` | unset | Comma separated. Who may be *admitted*: bound to an existing user by email, or provisioned. A person who is already bound keeps signing in; disable the user to stop them. |
| `LB_LOGIN_AUTO_PROVISION` | `off` | `member`: an allowed email with no user gets a new `member`. Needs an allowlist (otherwise the start fails). |
| `LB_PANEL_TOKEN_SIGNIN` | `off` | `on`: an owner or admin can sign in by pasting an admin-scope device token. Failures count against the authentication throttle. |
| `LB_SESSION_IDLE_MINUTES`, `LB_SESSION_MAX_HOURS` | `30`, `12` | Session idle timeout and absolute lifetime. |
