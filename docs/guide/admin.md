# Managing the team server

`livesearch-bridge admin` manages what `serve` serves: users, device tokens, storefront credentials, scopes,
workspaces, grants and the audit log. Every command is a client of the admin REST API
([reference](../reference/admin-api.openapi.json)), so the rules (roles, validation, audit) are the same whether you
run it on the server's database or from your laptop. Background: [ADR-0014](../adr/0014-access-model.md) (who may do
what) and [ADR-0015](../adr/0015-team-server.md) (storage, sealing, tokens).

Add `--json` to any command to print the API's JSON for scripts. Exit codes: `0` done, `1` refused or failed (the
message names an `LB_*` code), `2` the command line is wrong.

## Two targets

| Target | Use it | How |
|---|---|---|
| Local (default) | On the machine that holds the database | Opens `LB_DB_PATH` (default `./livesearch-bridge.db`) with the master key from `LB_MASTER_KEY_FILE` (or `LB_MASTER_KEY`). The same admin routes run in this process. It acts as the only owner, or as `--as <id\|email>` (an enabled owner or admin). |
| Remote | From anywhere | `--server https://livesearch.example.com` with a device token of scope `admin` in `LB_ADMIN_TOKEN`. `http://` is accepted for localhost only, and a redirect is not followed. |

`admin init`, `audit purge` and `rotate-keys` work on the local database only.

Secrets never go on the command line: `--key`, `--token`, `--api-key`, `--password` and similar are refused. A
storefront key is typed at a hidden prompt, or piped with `--key-stdin`. The only secret in the environment is
`LB_ADMIN_TOKEN` for a remote target (plus the master key, as for `serve`).

## Bootstrap

```sh
export LB_DB_PATH=/data/livesearch-bridge.db
export LB_MASTER_KEY_FILE=/run/secrets/lb-master-key     # openssl rand -base64 32 > file; chmod 600
livesearch-bridge admin init --name "Ada" --email ada@example.com --workspace team
```

`init` runs the migrations and creates the first owner, a workspace (no scopes yet), a grant for the owner on it and a
**two device tokens**, each printed once and labelled: an **admin** token (for `admin --server` and the admin API; set it
as `LB_ADMIN_TOKEN`) and an **mcp** token (for the owner's MCP client configuration). It writes everything in one atomic
batch, validates the name, email and workspace like the API, and refuses to run if any user exists. An owner has no tool
access without a grant, which is why `init` makes one.

`init` also prints a **setup code** (one use, 30 minutes; an unused one just expires). It is for [signing in to the panel](#signing-in-to-the-panel); ignore it if you only use device tokens.

Then add the storefront:

```sh
# 1. the key, sealed at rest (it is checked when a scope first uses it)
printf '%s' "$STOREFRONT_KEY" | livesearch-bridge admin credentials create --name shop-key --key-stdin
# 2. a scope: which storefront view of the catalog (no key in it). A Commerce scope must name its credential;
#    saving it runs one minimal search with that key
livesearch-bridge admin scopes create --name shop --api search --environment production \
  --environment-id <data space id> --website-code base --store-code main_website_store --store-view-code default \
  --credential shop-key
# 3. put the scope in the workspace
livesearch-bridge admin workspaces set-scopes team --scopes shop
```

Scope flags: `--api catalog-service|search|optimizer`, `--environment production|sandbox`, `--environment-id`,
`--website-code`, `--store-code`, `--store-view-code`, `--customer-group`, `--storefront-url`, and for Commerce
Optimizer `--region`, `--tenant-id`, `--view-id`, `--price-book-id`. `--file scope.json` takes the same fields as a JSON
object (plus optional `name` and `credential`). The stored configuration obeys the same rules as the YAML
configuration; a key or credential id inside it is refused.

## Signing in to the panel

People sign in with a browser, not with a device token. Configure `LB_PUBLIC_URL` and a provider
([settings](configuration.md#sign-in-and-the-panel-serve-and-the-worker)), then bind the first owner to a provider
account with a **setup code**:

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

After sign-in the **Overview** lists the screens the role may open, and **Account** shows who is signed in, how
recently, and signs out (this browser, or every browser):

![The overview](img/admin/overview.png)

![The account page](img/admin/account.png)

These pictures are generated by the browser tests (`pnpm docs:screenshots`, see [testing](../dev/testing.md)), so they
cannot drift from the panel.

Sessions end after 30 minutes idle or 12 hours, when the user is disabled or their role changes, on sign out, or from
the API: `GET /admin/v1/users/{id}/sessions`, `DELETE /admin/v1/sessions/{id}`, and `identities` likewise. A person
sees and ends their own with `/admin/v1/me/sessions` (a panel session of any role; a device token is refused).
Sensitive actions (creating tokens, changing credentials, roles, disabling users, setup codes, deleting workspaces)
need a sign-in from the last 10 minutes: the API answers `403 LB_ADMIN_REAUTH_REQUIRED` and the panel sends the
person through `/auth/reauth`. A device token is not asked: holding it is the proof.

## Admin panel

Owners and admins manage the server in the browser at `/admin` (members see only their own pages). Every screen works
without JavaScript, every change goes through the admin API (the same rules, roles and audit rows as the CLI), and every
form is protected against cross-site requests. Sensitive changes ask for a sign-in from the last 10 minutes and bring
you back to the page afterwards.

| Screen | What it does |
|---|---|
| Credentials | Add a storefront key (a password field; it is sealed and never shown again), replace it, check it, delete it. Lists show the type, the last four characters and the status of the last check. Owners also add **admin key pairs** (below). |
| Scopes | Create and edit data spaces. Choose the API kind first; the form explains the environment id, environment, website, store and store view codes and the customer group. **Test scope** runs the `whoami` probe (one upstream request) and tells whether Live Search accepts the key and whether the scope sees products. |
| Workspaces | Create (mode, tool groups, tool allow-list, call budget, daily quota, scopes, default scope), edit, disable or enable, delete. The mode is chosen at creation. Each workspace page lists who has access and gives or removes it (a grant page narrows scopes, groups, tools and budget). |
| Users | Add people, change roles, disable, enable, delete; see and end their sessions, unbind sign-in identities; owners create a setup code for an owner or admin (shown once, with a copy button). Only owners touch owners and admins; the last enabled owner is protected. |
| Tokens | Every device token, filterable by user; create one for a user (the secret is shown once, on the page that creates it, never cached), revoke one, or revoke all of a user. Admins see and manage the tokens of members and their own. |

Credentials: the list shows only the last four characters and the result of the last check; a credential has its own
page to check, replace and delete.

![The credentials list](img/admin/credentials.png)

![One credential: status, check, replace and delete](img/admin/credential.png)

Scopes: choose the API kind first, then fill in the form for that kind. **Test scope** answers on the scope page.

![The scopes list](img/admin/scopes.png)

![Choosing the API kind of a new scope](img/admin/scope-new.png)

![The form of a Live Search scope](img/admin/scope-form.png)

![A scope after Test scope](img/admin/scope.png)

Workspaces and grants:

![The workspaces list](img/admin/workspaces.png)

![A new workspace](img/admin/workspace-new.png)

![A workspace with the people who have access](img/admin/workspace.png)

![A grant, which can only narrow the workspace](img/admin/grant.png)

Users: sessions and sign-in identities are on the user's page.

![The users list](img/admin/users.png)

![One user with sessions and identities](img/admin/user.png)

![A setup code, shown once](img/admin/setup-code.png)

Tokens:

![The tokens list](img/admin/tokens.png)

![A new token, shown once](img/admin/token-created.png)

Lists are paged by keyset (25 rows per page, Previous and Next links with opaque cursors): a page costs one bounded
database query however many rows exist. The admin API pages the same way: `GET /admin/v1/{users,credentials,scopes,workspaces,grants,tokens}`
take `limit` (1 to 200, default 50) and `cursor`, and answer `{ items, next, prev }`; without either parameter a list
answers every row as before. A cursor that is not one of ours is a `400`.

## Users and tokens

```sh
livesearch-bridge admin users create --name "Bo" --email bo@example.com            # a member
livesearch-bridge admin users create --name "Cy" --email cy@example.com --role admin
livesearch-bridge admin tokens create bo@example.com --name laptop --days 90        # an mcp token, shown once
livesearch-bridge admin tokens create me --name cli --scope admin                   # an admin token (owners and admins only)
livesearch-bridge admin tokens list bo@example.com
livesearch-bridge admin tokens revoke <prefix|id> --user bo@example.com
livesearch-bridge admin tokens revoke-all bo@example.com
livesearch-bridge admin users disable bo@example.com
```

Roles: an **owner** does everything and is the only one who creates, promotes, demotes, disables or deletes owners and
admins (and manages their tokens) or rotates the master key. An **admin** manages credentials, scopes, workspaces,
grants, members and their tokens, and reads the audit log. A **member** manages nothing in the admin API except their
own things under `/me` with a panel session: their tokens, sessions and personal scopes (see below). The last enabled
owner cannot be demoted, disabled or deleted, however many requests race. A role never grants tool access; a grant does.

Every device token has a **scope**. `mcp` (the default) goes into an agent's MCP configuration and reaches `/mcp/*`
only. `admin` reaches `/admin/*` only, can be created only for an owner or admin, and is revoked when its user is
demoted to member or disabled. A token of the wrong scope gets the same `401` as an unknown one. Lists show the scope.

A token lives 90 days by default (1 to 365), a user holds at most 20 live ones, and the token itself is never shown
again: only its prefix, name and dates.

## Credentials: check and status

A credential holds one storefront key, sealed with AES-GCM under the first master key. Lists show its name, the last
four characters, and the result of its last check (`status`, `statusCode`, `checkedAt`); never the key.

A key is checked by one minimal search (cost 1) against a **scope that uses it**, because a key alone does not say
which data space to ask. So the check needs a scope:

- `--scope <name>`: an existing scope. Or `--file scope.json`: a scope configuration used for the check only.
- With neither, the first scope that references the credential is used. A credential with no scope yet is saved with
  status `unknown` and is checked the first time a scope that references it is created or changed.

The check runs on save (`credentials create`, `set-key`, and `scopes create/update` with a credential) and on demand:

```sh
livesearch-bridge admin credentials test shop-key
livesearch-bridge admin credentials set-key shop-key --key-stdin       # replace the key; checked again
```

The answer is our own code and sentence, never the key or upstream text. A failed check makes the command exit `1`.

| Code | Meaning | Stored status |
|---|---|---|
| (none) | Live Search accepted the key | `ok` |
| `LB_UPSTREAM_AUTH` | HTTP 401: the environment id is probably wrong, or does not match sandbox or production | `failed` |
| `LB_UPSTREAM_FORBIDDEN` | HTTP 403: the key is revoked, mistyped or not allowed for this environment id | `failed` |
| `LB_UPSTREAM_REJECTED` | The API kind or the environment of the scope does not match this data space | `failed` |
| `LB_UPSTREAM_UNAVAILABLE`, `_TIMEOUT`, `_RATE_LIMITED`, `_ERROR` | Live Search could not be reached or answered unusably: inconclusive | `unknown` |

A credential that a scope still uses cannot be deleted.

## Admin key pairs (owners only)

The tools, their risks and troubleshooting are in [admin tools](admin-tools.md); this section is the server side.

The admin read tools (ADR-0020: synonyms, merchandising rules, facet configuration, search analytics) need the store's
Services Connector key pair: an **API key** and an **RSA private key**. That pair can change every data space of its
Commerce project, so the team server treats it more strictly than a storefront key:

- Only an **owner** can store, replace, delete or attach one (admins and members get 403). Changing the configuration of
  a scope that has one, and enabling the `admin` group on a workspace, are the owner's too. The group is not in the
  default groups, and a pass-through workspace never serves it (the request brings only a storefront key).
- **Who sees admin data is decided by the owner alone.** An administrator can do everything else with workspaces,
  scopes and grants, but gets 403 (`LB_ADMIN_FORBIDDEN`, "This needs the owner role: ...") when the action would widen
  or change that exposure: giving a grant the `admin` group, or changing a grant that has it; replacing the scopes of a
  workspace that has the `admin` group, or adding or removing a scope that has an admin key pair attached (on any
  workspace); deleting a scope that has an admin key pair attached. An administrator can still give a grant on a
  workspace that has the `admin` group, as long as the grant does not give `admin`.
- **A grant never gets `admin` by default.** A grant with `groups: null` means every group of the workspace **except
  `admin`**; the admin group reaches a person only when it is named in the grant's `groups` (by the owner). So turning
  the `admin` group on for a workspace later does not extend the grants it already has: each person who should read
  admin data needs the owner to name it in their grant. (An `admin` named in a grant stays in it; if the workspace
  drops and later regains the group, it applies again.)
- **People who hold `admin` or `writes` are managed by owners only.** Creating a token for them, changing their email or
  role, their sign-ins and setup codes, and enabling them again get 403 for an administrator, who could otherwise act as
  them. An administrator can still disable them and revoke their tokens. A token issued by somebody who is neither its
  user nor an owner does not carry these two groups; let an owner issue it, or connect the client with OAuth.
- **Giving somebody `admin` or `writes` for the first time starts them fresh.** Their sessions, connected apps, linked
  sign-ins and tokens issued by others end, because an administrator may have prepared one. Check the email on the grant
  screen: whoever signs in with it is this person. People bound with a setup code to an account with another email need a
  new setup code.
- [Writes](writes.md#approval-on-the-team-server) have the same rules, plus the workspace's write policy, "allow writes"
  on a scope, and the tool list, default scope, re-enabling and deletion of a workspace that writes.
- The admin API key must differ from the storefront API key of the scope. Attaching a key pair, replacing either key or
  changing a scope's storefront credential is refused with 400 when the two would be equal (compared by fingerprint,
  never shown). The credential check (`POST /admin-credentials/{id}/test`) is limited to one every two seconds per
  credential (409 otherwise).
- It is one credential of kind `admin-key-pair`: both secrets sealed together under the master key, bound to the
  credential row, with a `gateway` (`production` or `sandbox`: the gateway the key pair was registered with). Lists show
  name, kind, gateway, the last four characters of the API key and the status, never a secret.
- The private key must be an RSA key in **PKCS#8** PEM form (its first line names a `PRIVATE KEY`, with no `RSA` and no
  `ENCRYPTED`). A PKCS#1 key (first line names an `RSA PRIVATE KEY`) is refused with the fix:
  `openssl pkcs8 -topk8 -nocrypt -in key.pem -out key.pkcs8.pem`. An encrypted key is refused too.
- A scope has at most one, attached after creation. Commerce Optimizer scopes cannot have one; personal scopes (ADR-0018)
  never do. Admin tools are offered to a caller only when the workspace enables the `admin` group and a scope the caller
  reaches has an admin key pair.
- Every change is audited without secrets: `admin-credential.create`, `.set-key`, `.test`, `.status`, `.delete`,
  `scope.admin-attach`, `scope.admin-detach`. A transfer bundle carries admin key pairs like storefront keys.

In the panel: **Credentials, Add an admin key pair** (a password field for the API key, a text area for the PEM that
is never filled back in), and on the scope page the **Admin credential** card (attach or detach, owners only). The
workspace and grant forms show an **admin** box to owners only; an administrator whose workspace or grant already has
the group keeps it when saving, and a refused change shows that it needs an owner.

```sh
# API: the secrets travel in the body only and are never echoed
POST   /admin/v1/admin-credentials            {name, apiKey, privateKey, gateway, probe?: {scope}}
PUT    /admin/v1/admin-credentials/{id}/key   {apiKey, privateKey, gateway?, probe?: {scope}}
POST   /admin/v1/admin-credentials/{id}/test  {scope?}     # one signed read-only request (__typename)
DELETE /admin/v1/admin-credentials/{id}                    # refused while a scope uses it
PUT    /admin/v1/scopes/{id}/admin-credential {credentialId}
DELETE /admin/v1/scopes/{id}/admin-credential
```

The check sends one signed `__typename` query and nothing else. Its answer is our own code and sentence: the gateway
answers HTTP 403 for a bad signature, the wrong key pair, an expired token and a wrong gateway alike, so
`LB_UPSTREAM_FORBIDDEN` lists the usual causes. After a leak, rotate the key pair in the Commerce admin (Services
Connector) and replace it here.

## Connected apps and OAuth

With `LB_OAUTH=on`, people connect claude.ai, the Claude mobile apps and other OAuth clients from the client itself:
they paste `{LB_PUBLIC_URL}/mcp/{workspace}`, sign in and allow on a consent page. Each person sees and disconnects
their own connections under **Connected apps**; owners and admins see every connection on the **OAuth** screen (with
the owner boundary), owners delete clients and switch dynamic registration there, and the audit viewer filtered by
`oauth.*` shows consents, connections and refusals. The same operations are in the admin API (`/me/connections`,
`/connections`, `/oauth/clients`, `/oauth/settings`). See [OAuth](oauth.md).

## My access, Connect and personal scopes

Every signed-in person, whatever the role, has two panel pages.

- **My access** (`/admin/me`): the workspaces they can use and what they are offered in each (tool groups, tools, call
  budget, daily limit, scopes), their device tokens (create an `mcp` token, shown once; revoke), their personal scopes
  and their sessions. The same data is available at `/admin/v1/me/grants`, `/me/tokens`, `/me/scopes` and
  `/me/sessions` (a panel session only; a device token is refused).
- **Connect** (`/admin/connect`): pick one of your workspaces and get its address, `{LB_PUBLIC_URL}/mcp/{workspace}`,
  and the configuration for Claude Code, Claude Desktop, VS Code, Cursor, Windsurf and other clients. "Create token for
  this snippet" makes an `mcp` token and shows the snippets with it filled in, once, in the response to that form (never
  in a URL or a redirect). Any later visit shows `YOUR_DEVICE_TOKEN` instead. Claude Desktop reaches a remote server
  through the `mcp-remote` proxy in its configuration file; its Connectors screen uses OAuth, which this server does
  not offer. For a pass-through workspace the snippets also carry the `LB-Api-Key` and `LB-Environment-Id` headers.

**Personal scopes** (ADR-0018): a workspace owner or admin allows them by turning on `memberScopes` on the workspace
(`POST /workspaces` and `PATCH /workspaces/{id}`, stored workspaces only). A person then adds a scope of their own with
their own key under My access. It is usable only by them, only in workspaces that allow it, and shows up next to the
workspace scopes as an extra `scope` name. The key is checked when it is saved (one search) and can be checked again
every 10 seconds at most. Up to 10 per person. A workspace scope with the same name wins. Creating, replacing the key
and deleting need a recent sign-in. An owner or admin can see that a person has personal scopes and delete one
(`GET /users/{id}/member-scopes`, `DELETE /member-scopes/{id}`), but nobody can read a key.

![My access](img/admin/me.png)

![Connect, with the snippets for each client and a placeholder for the token](img/admin/connect.png)

![Connect after creating a token: the token is filled in once](img/admin/connect-token.png)

## Workspaces and grants

```sh
livesearch-bridge admin workspaces create --name team --groups core,search,catalog --call-budget 20 --daily-quota 5000
livesearch-bridge admin workspaces update team --tools whoami,search_products     # allow-list; --tools all clears it
livesearch-bridge admin grants create --workspace team --user bo@example.com --scopes shop --call-budget 10
livesearch-bridge admin grants update <grant id> --reset scopes
livesearch-bridge admin grants update <grant id> --daily-quota 500                # this person's share; none clears it
```

Groups are `core`, `search`, `catalog`, `diagnostics` and `admin` (`writes` is reserved). `admin` is opt-in, owner only, and not for pass-through workspaces (see Admin key pairs). A grant with no groups gets every group of its workspace except `admin`: name `admin` in the grant to give it (owner only). Tool names must exist, the
call budget is capped at the core hard limit (100; the server's `LB_CALL_BUDGET` ceiling can lower it), and a grant can only narrow its workspace (a subset of its scopes,
groups and tools, a lower budget). One grant per user and workspace. A disabled user or workspace, or an expired or
revoked token, gets the same `404` as a workspace that does not exist.

## Audit

```sh
livesearch-bridge admin audit list --action admin --since 2026-12-01 --limit 50
livesearch-bridge admin audit list --user bo@example.com --before-id 1200      # page back with --before-id
livesearch-bridge admin audit purge --older-than-days 90                       # local database only
```

Every admin change writes a row first, in the same transaction as the change: who, when, which action
(`credential.create`, `grant.update`, ...), the id it touched, and the **names** of the fields sent, never values. The
server also purges by `LB_AUDIT_RETENTION_DAYS`; `audit purge` is the manual form and records that it ran.

### Audit log (panel)

Owners and admins read the log at **Audit** (`/admin/audit`), newest first, 50 rows a page. Filter by user, workspace,
tool or action name (exact), kind (tool call, administration, sign-in), outcome (`ok`, errors only, or one `LB_*` code)
and a range of UTC days; "Older" keeps the filters. **Details** on a row shows the request id, the **names** of the
arguments (never their values), the scopes, upstream requests, duration, and the session or token that made the call.
The same filters exist on `GET /admin/v1/audit` (`name`, `outcome`, `errorsOnly`, with `userId`, `workspaceId`,
`action`, `since`, `until`, `beforeId`).

![The audit log filtered to one tool, with a row opened](img/admin/audit.png)

## Usage

**Usage** (`/admin/usage`, owners and admins) shows, for the last 30 UTC days, the calls and upstream requests of each
workspace per day next to its daily quota (a bar and the percentage), today's use, and the calls per tool (totals and per
day). Choose one workspace or all of them. The numbers come from `GET /admin/v1/usage` and `GET /admin/v1/usage/tools`
(`workspace`, `from`, `to`; at most 90 days). Per-tool counts start from the day the server was upgraded to this version;
earlier days only have the totals. Per-tool rows are purged with the audit retention (`LB_AUDIT_RETENTION_DAYS`).

**Per person.** The same screen lists each person's calls and upstream requests per workspace and day next to the quota
of their grant (`GET /admin/v1/usage/users`, or `livesearch-bridge admin usage users [--workspace w] [--from d] [--to d]`).
Everybody, members included, sees their own under **My access** (`/admin/me`): today's use against their quota and the
last 30 days, and nobody else's (`GET /admin/v1/me/usage`, `admin usage me`). Per-person rows are purged with the audit
retention and counted from the day of the upgrade. Changing the daily quota of somebody who holds `writes` or `admin` in
a grant is the owner's, as their other access is.

![Usage per workspace, day and tool](img/admin/usage.png)

## Rotating the master key

1. Generate a new key: `openssl rand -base64 32`.
2. Put it **first** in `LB_MASTER_KEY` (comma separated) or on the first line of `LB_MASTER_KEY_FILE`, and keep the old
   one after it. The first key seals, all of them open.
3. **Restart the server** so it holds both keys. A running server knows only the keys it started with and could not open
   a value re-sealed with a key it has not loaded.
4. Run `livesearch-bridge rotate-keys` (`--batch-size N`, 1 to 1000). It re-seals every stored key in batches, can be
   repeated or interrupted, and reports `checked`, `resealed`, `skipped` (already current), `conflicts` (changed
   while it ran) and `failed` (could not be opened; left untouched). It ends with a scan of every stored key against
   the first key only and exits `1`, saying to keep the old key, unless none remains.
5. Make sure every running server was restarted with the new key first (a server still on the old key seals new
   credentials with it; run `rotate-keys` again if one did). Only then drop the old key from the configuration and
   restart the server. Startup fails if a stored key names a master key that is not configured.

The full procedure, with backups first and the commands checked in CI, is in the
[self-hosting guide](self-hosting.md#key-rotation).

## Moving to a Worker: export and import

`livesearch-bridge admin export --out <file> [--key-file <file>]` (local database only) writes an encrypted bundle of
the users, credentials (opened with the master key and sealed again inside the bundle), scopes, workspaces with their
scope links, grants and live device-token hashes. It is sealed with AES-256-GCM under a fresh random **transfer key**,
which goes to the `--key-file` (a new file, mode 0600) or, without it, is printed once on stderr. The bundle file is
written with mode 0600 and nothing is ever overwritten; both paths are checked (absent, and their folder exists) before
anything is read or written, and the key file is removed again if the bundle cannot be written. On Windows there is no
mode 0600: only the permissions of the folder protect the files, and the command says so. The audit log is not
exported; the export itself is recorded as `database.export`.

**Stop `serve` (or freeze writes) while exporting.** The tables are read one after another, not in one snapshot, so a
write in between can make the bundle mix two states. Tokens revoked on the old server after the export come back as
live after the import: revoke them again on the Worker. `import` reports how many device tokens it carried over.

`livesearch-bridge admin import --bundle <file> --key-file <file> (--url <worker url> | --local)` sends the bundle to the
bootstrap endpoint of a Worker (`POST /admin/v1/bootstrap` with `{"import": <bundle>}`), or writes an empty local
database with `--local`. The bootstrap secret is read from `--bootstrap-secret-file`, else `LB_BOOTSTRAP_SECRET`, else a
hidden prompt; the transfer key from `--key-file` or a hidden prompt. Neither is ever an argument value (`--secret`,
`--key` and the like are refused). An import works only on an empty database, re-seals every credential under the
target's first master key and keeps device tokens working. The whole procedure is in the
[Cloudflare guide](cloudflare.md#moving-a-serve-database-to-a-worker).

## Moving scopes: YAML, `serve` and a Worker

`admin scopes export` and `admin scopes import` move scopes and their credentials into a server that is already in use,
and back to a configuration file. They do not move users, workspaces or grants (that is `admin export`, above, into an
empty database). Both work on the local database and with `--server`, and are the owner's.

```sh
# Without a passphrase: no key at all. The command names the credentials to supply on the other side.
livesearch-bridge admin scopes export --out scopes.json [--scopes shop,outlet]
livesearch-bridge admin scopes export --out livesearch.yaml --format yaml      # keys as ${VARIABLE} references

# With the keys, encrypted. Only where the database is: a server never hands out a key.
livesearch-bridge admin scopes export --out scopes.bundle --with-keys          # asks for the passphrase twice
livesearch-bridge admin scopes export --out scopes.bundle --passphrase-file words.txt

# Import a bundle, a document or a YAML file.
livesearch-bridge admin --server https://livesearch.example.com scopes import --in scopes.bundle
NORTH_KEY=... livesearch-bridge admin scopes import --in livesearch.yaml
```

- **Keys.** They leave only inside a bundle encrypted with your passphrase (at least 12 characters; scrypt, then
  AES-256-GCM). The passphrase comes from a hidden prompt, `--passphrase-file` or `--passphrase-env <NAME>`, never from an
  argument. The command line derives the key; no server does.
- **A document without keys** is imported after you create the credentials it names, under the same names
  (`admin credentials create --name <name>`). They are used as they are.
- **YAML.** Export writes `${LIVESEARCH_KEY_...}` references, never a key. Import reads the file as the stdio server does
  (a literal key is refused) and resolves each reference **now**, from the environment of the command: the server stores
  the key sealed, and changing the variable later changes nothing there. `tools`, `groups` and `callBudget` of the file
  belong to a workspace and are not imported.
- **All or nothing.** Everything is checked first and written in one transaction. A scope or credential name that exists
  is refused; `--replace` overwrites it, and is refused when a key to be replaced is also used by a scope outside the
  file.
- **Privileged settings.** Admin key pairs are exported and attached only with `--with-admin-keys`. An import never
  allows writes; a replaced scope whose configuration, credential or admin key changed stops allowing them, and one
  whose configuration or credential changed loses its admin key pair unless the file attaches one.
- Files are written with mode 0600 and never overwritten. Attach imported scopes to a workspace with
  `admin workspaces set-scopes`.

## Remote use

```sh
export LB_ADMIN_TOKEN=lbt_...      # a device token of scope admin (an owner's or admin's); an mcp token is refused
livesearch-bridge admin --server https://livesearch.example.com credentials list --json
```

The token is sent in an `Authorization` header only to the URL you give, never followed through a redirect. Use a
token with the least role you need and revoke it when the job is done.

### Checking a workspace with an MCP token

`doctor --remote` checks what a person's client would get: that the server answers, that the token is accepted, and
which tools and scopes it is granted. It needs an `mcp` token, from the environment only:

```sh
export LB_REMOTE_TOKEN=lbt_...
livesearch-bridge doctor --remote https://livesearch.example.com/mcp/main
```

It sends `initialize`, `tools/list` and `whoami` (which runs one search, so it counts against rate limits and quota),
over https only (http for localhost), follows no redirect and prints the server's text with control characters removed.

| Exit | Meaning |
|---|---|
| 0 | OK |
| 1 | The server refused or failed (403, 429, 5xx), or its connection to Live Search does not work |
| 2 | Usage: no URL, no token, or a URL that is not allowed |
| 3 | Unreachable (DNS, connection, TLS, timeout) |
| 4 | Not a livesearch-bridge at this URL (or a redirect) |
| 5 | 401: the token is wrong, expired, revoked or an admin token |
| 6 | 404: no workspace of that name for this token, or a wrong path |

The API itself is documented in [`admin-api.openapi.json`](../reference/admin-api.openapi.json) (also served, to
authenticated callers, at `/admin/v1/openapi.json`); regenerate it with `pnpm docs:admin-api`.
