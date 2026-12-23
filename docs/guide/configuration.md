# Configuration

Settings come from environment variables (one scope) or a YAML file (several named scopes). Unknown `LB_*`
variables are rejected, so a typo fails loudly instead of being ignored.

## Environment variables

| Variable | Default | Meaning |
|---|---|---|
| `LB_ENVIRONMENT_ID` | (required) | Data space id (`Magento-Environment-Id`). Without it the server starts [without credentials](#starting-without-credentials). |
| `LB_API_KEY` | (required) | Storefront API key (`X-Api-Key`): 8 to 512 visible ASCII characters. Never logged or shown; `whoami` shows the last 4 characters. When it (or `LB_ENVIRONMENT_ID`) is unset or empty, the server starts [without credentials](#starting-without-credentials). |
| `LB_API_KEY_KEYCHAIN` / `LB_ADMIN_API_KEY_KEYCHAIN` | | Name of a [keychain entry](#os-keychain) to read the storefront or admin API key from. |
| `LB_ADMIN_API_KEY` / `LB_ADMIN_PRIVATE_KEY_FILE` / `LB_ADMIN_GATEWAY` | | The optional [admin credential](#admin-credential): the Services Connector API key, the path of its private key file, and `production` (default) or `sandbox`. Key and file go together; one without the other fails startup. |
| `LB_ADMIN_URL` | | The Commerce admin base URL (https, no query or fragment). When set, admin tools add links to the Live Search admin pages (in structured content only); the links are built from this value only, never from upstream text. The path may use only letters, digits and `. _ ~ - /`: no spaces, percent-encoding or Markdown punctuation. The admin API key must differ from `LB_API_KEY`. The page paths are to-verify (`docs/RESEARCH.md`). |
| `LB_WRITES` | `off` | `on` or `off`. One of the four switches of [writes](#writes). |
| `LB_ADMIN_WRITES` | `off` | `on` allows writes on the environment-variable scope. With `LB_CONFIG` use `writes: true` in the scope's `admin` block instead. |
| `LB_WRITES_PER_HOUR` | `30` | Most approved changes per hour, 1 to 1000. |
| `LB_WRITES_DB` | state directory | Absolute path of the local change store. See [writes](writes.md#what-is-stored-and-where). |
| `LB_ENVIRONMENT` | `production` | `production` or `sandbox`. Must match the key. |
| `LB_API` | `catalog-service` | `catalog-service` (all tools), `search` (Live Search GraphQL; no variants) or `optimizer` (Commerce Optimizer catalog view; see [below](#commerce-optimizer-catalog-views)). |
| `LB_WEBSITE_CODE` | `base` | Website code. |
| `LB_STORE_CODE` | `main_website_store` | Store **group** code (not the store view code). |
| `LB_STORE_VIEW_CODE` | `default` | Store view code. |
| `LB_CUSTOMER_GROUP` | `0` | Customer group id (hashed for you) or a 40-character SHA-1 hex. `0` is not-logged-in. |
| `LB_CUSTOMER_GROUP_NAMES` | | Display names for customer groups, `0=Guest,2=Wholesale` (group id or sha1 hash, then a name). See [Customer group names](#customer-group-names). |
| `LB_OPTIMIZER_REGION` / `LB_OPTIMIZER_TENANT_ID` / `LB_OPTIMIZER_VIEW_ID` / `LB_OPTIMIZER_PRICE_BOOK_ID` / `LB_OPTIMIZER_POLICIES` | `na1` / (required) / (required) / | / | Only with `LB_API=optimizer`. See [Commerce Optimizer](#commerce-optimizer-catalog-views). |
| `LB_STOREFRONT_URL` | | Base URL of the storefront (`https://shop.example.com`). Turns on [storefront links](#storefront-links). |
| `LB_STOREFRONT_PRODUCT_PATH` / `LB_STOREFRONT_SEARCH_PATH` / `LB_STOREFRONT_CATEGORY_PATH` | `{url_key}.html` / `catalogsearch/result/?q={phrase}` / `{category_path}.html` | Link path patterns, relative to the storefront URL. Need `LB_STOREFRONT_URL`. |
| `LB_TOOLS` | all | Comma-separated tool names to offer. |
| `LB_GROUPS` | `core,search,catalog,diagnostics` | Comma-separated tool groups to offer. `admin` is opt-in and only offers tools when a scope has an [admin credential](#admin-credential). `writes` is opt-in and needs all four switches of [writes](#writes). |
| `LB_CALL_BUDGET` | `20` | Most Live Search requests one tool call may make (max 100). Tools that need more are hidden. |
| `LB_CONCURRENCY` | `5` | Parallel requests per credential (max 25). |
| `LB_LIMITS_DEFAULT_ROWS` / `LB_LIMITS_MAX_ROWS` | `20` / `100` | Rows per call when `limit` is not given / at most. |
| `LB_LIMITS_RESPONSE_BYTES` | 4 MiB | Largest upstream response read. |
| `LB_LIMITS_TIMEOUT_MS` | `20000` | Per-request timeout. |
| `LB_TASKS` | `on` | `off` answers every call at once. When on, the long read tools run as [MCP tasks](tasks.md) for clients that declare the extension. |
| `LB_APPS` | `on` | `off` hides the [result view](apps.md) from clients that can render one. |
| `LB_WEBHOOK_HOSTS` | off | `serve` and the Worker: the hosts a [monitor](monitors.md) webhook may name, comma-separated exact host names. |
| `LB_OTLP_ENDPOINT` / `LB_OTLP_HEADERS` | off | Sends traces, metrics and logs to an OTLP/HTTP collector. See [telemetry](telemetry.md). `OTEL_*` variables are not read. |
| `LB_LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error` (stderr). |
| `LB_CACHE` | `on` | `off` (any letter case) turns the response cache off. When on, attribute metadata and the category tree are reused for 10 minutes and identical searches for 30 seconds, per credential, scope and customer group; a result says in `_meta` when it used the cache and how old the entry was. |
| `LB_CONFIG` | | Path to a YAML file (below). With it, `LB_CUSTOMER_GROUP_NAMES`, `LB_STOREFRONT_*` and `LB_OPTIMIZER_*` are refused: set those per scope in the file. Responses with warnings are never cached. |
| `LB_SCOPE` | | With `LB_CONFIG`: which scope is the default. |

`LB_TEST_ENDPOINT` exists for this project's tests and only accepts a loopback URL.

## Starting without credentials

A registry or a client can see what the server offers before anybody gives it a key (ADR-0024). When
`LB_ENVIRONMENT_ID` or the key is missing (tenant or view id for Commerce Optimizer), the server starts and lists the
tools, prompts and resources its settings select. Every call answers `LB_CONFIG_MISSING` naming what is missing, and
nothing is sent to Adobe. Admin and write tools are not listed in this state.

Only missing credentials do this: a malformed or contradictory setting still stops the server at start, and so does a
`${NAME}` reference in `LB_CONFIG` to a variable that is not set. `livesearch-bridge doctor` reports what is missing and
exits 1.

## OS keychain

A key can stay in the operating system's keychain instead of a client configuration file (stdio only; `serve` and the
Worker keep their own [sealed keys](self-hosting.md)). It is opt-in: name an entry, and the server reads it at start.

Store the key with the system's tool. Each command below asks for the key, so it never appears in your shell history or
in a process list. `shop` is the entry name you choose (letters, digits, `- _ . @`, up to 128).

macOS (`-w` goes last and prompts):

```sh
security add-generic-password -U -s livesearch-bridge -a shop -w
```

Linux (needs `secret-tool`, package `libsecret-tools` or `libsecret`, and a running keyring such as GNOME Keyring or
KWallet; a server without a desktop session usually has none):

```sh
secret-tool store --label='livesearch-bridge shop' service livesearch-bridge account shop
```

Windows, in Windows PowerShell 5.1 (`powershell.exe`, not `pwsh`):

```powershell
[void][Windows.Security.Credentials.PasswordVault,Windows.Security.Credentials,ContentType=WindowsRuntime]
$secure = Read-Host -AsSecureString 'API key'
$plain = [System.Net.NetworkCredential]::new('', $secure).Password
$entry = New-Object Windows.Security.Credentials.PasswordCredential('livesearch-bridge', 'shop', $plain)
(New-Object Windows.Security.Credentials.PasswordVault).Add($entry)
```

Then name the entry instead of giving the key:

```sh
LB_API_KEY_KEYCHAIN=shop
LB_ADMIN_API_KEY_KEYCHAIN=shop-admin   # optional; the private key stays a file
```

```yaml
defaults:
  apiKeyKeychain: shop
  apiKey: ${LB_API_KEY}            # optional: used when the entry cannot be read
scopes:
  guest:
    admin:
      apiKeyKeychain: shop-admin
      privateKeyFile: /home/me/.config/lb/admin-key.pem
```

A scope that sets `apiKey` or `apiKeyKeychain` replaces both of the settings from `defaults`.

Precedence: a readable entry wins over the variable (a warning says the variable is unused). When the entry cannot be
read, the variable is used if set, with a warning saying why. With neither, a storefront key from the environment is
just missing ([setup mode](#starting-without-credentials)); an admin key, or a YAML scope with no `apiKey` reference,
stops the server with the reason. `livesearch-bridge doctor` prints where each key came from, never the key.

The tool is run by its absolute path (`/usr/bin/secret-tool` or the NixOS system path, `/usr/bin/security`, Windows
PowerShell under `%SystemRoot%`), with no shell and a 15 second limit, so a locked keyring can delay the start. A
keychain keeps the key out of files; it does not hide it from other programs running as you.

## YAML: several scopes

```yaml
# LB_CONFIG=/path/to/livesearch.yaml
defaults:
  environmentId: 00000000-0000-0000-0000-000000000000
  apiKey: ${LIVESEARCH_KEY}        # only as an environment reference, never the key itself
  environment: production
scopes:
  guest: {}                        # defaults + base / main_website_store / default, group 0
  wholesale:
    customerGroup: 2
  french:
    storeViewCode: fr
defaultScope: guest
tools: [whoami, search_products, get_facets, diagnose_product_visibility, compare_search_scopes]
callBudget: 20
```

Scope keys: `environmentId`, `apiKey`, `apiKeyKeychain`, `environment`, `api`, `websiteCode`, `storeCode`, `storeViewCode`,
`customerGroup`, `customerGroupNames`, `storefrontUrl`, `storefrontProductPath`, `storefrontSearchPath`,
`storefrontCategoryPath`. Any scope key may also sit in `defaults`. Top-level keys: `defaults`, `scopes`, `defaultScope`, `tools`, `groups`, `callBudget`.

Tools take `scope: "wholesale"` to use a named scope and `customer_group: "2"` to override the group for one call.
`compare_search_scopes` compares two or three of them, or two or three customer groups of one scope
(`customer_groups: ["0", "2"]`, optionally with `scope`; give either `compare` or `customer_groups`, not both).
`get_product` also takes `customer_groups` (two or three) and returns price and availability per group, one request
per group.

## Admin credential

The `admin` tool group reads search configuration (synonyms, search and category rules, facet configuration, search
analytics) from the Live Search admin API (ADR-0020). It needs the Services Connector key pair of the Commerce
project, not the storefront key. **That key pair can also write, and it reaches every data space of its project.**
livesearch-bridge only reads and only ever sends the environment id you configured, but anyone who holds the key pair
holds more than this server uses. Rotate it in the Commerce admin (Services Connector) if it leaks. The full guide, with
setup on the team server, the tools and troubleshooting, is [admin tools](admin-tools.md).

| Setting (env / YAML `admin:` per scope) | Meaning |
|---|---|
| `LB_ADMIN_API_KEY` / `apiKey`, or `LB_ADMIN_API_KEY_KEYCHAIN` / `apiKeyKeychain` ([keychain](#os-keychain)) | The Services Connector API key. In YAML it must be an environment reference such as `${LB_ADMIN_API_KEY}`, like the storefront key. |
| `LB_ADMIN_PRIVATE_KEY_FILE` / `privateKeyFile` | Path of the private key, a PKCS#8 PEM (`BEGIN PRIVATE KEY`). The key itself is never a setting. The file is read once at start; a warning goes to stderr when group or others can read it (`chmod 600`). A PKCS#1 key (`BEGIN RSA PRIVATE KEY`) is refused: convert it with `openssl pkcs8 -topk8 -nocrypt -in key.pem -out key.pkcs8.pem`. |
| `LB_ADMIN_WRITES` / `writes` | `on`, or `writes: true` in YAML: allow [writes](#writes) on this scope. Off by default. |
| `LB_ADMIN_GATEWAY` / `gateway` | `production` (default) or `sandbox`: the gateway of the key pair the data space was registered with, not the type of the data space. A wrong choice answers `Authorization failed`; try the other one. |

```yaml
scopes:
  shop:
    environmentId: 0a1b2c3d-0000-0000-0000-000000000000
    apiKey: ${LB_API_KEY}
    admin:
      apiKey: ${LB_ADMIN_API_KEY}
      privateKeyFile: /home/me/.config/lb/admin-key.pem
      gateway: production
```

Enable the tools with `LB_GROUPS=core,search,catalog,diagnostics,admin`. They are offered only when at least one scope
has an admin credential; `whoami` shows which scopes have one and why admin tools are missing. A Commerce Optimizer
scope cannot have one, and the credential applies only with the settings of its own scope (not with `LB_CONFIG`
environment overrides). `livesearch-bridge doctor` reports whether each scope has one, never its value.

## Writes

The `writes` group proposes changes to synonyms and merchandising rules that a person approves. All four switches are
needed: the group, the admin credential, a scope that allows writes and `LB_WRITES=on`. With only some of them the
server says on stderr which are missing and offers no write tool. Read the [writes guide](writes.md) first.

| Setting (env / YAML) | Default | Meaning |
|---|---|---|
| `LB_GROUPS` / `groups` | no `writes` | Must include `writes`. |
| `LB_ADMIN_API_KEY`, `LB_ADMIN_PRIVATE_KEY_FILE` / `admin.apiKey`, `admin.privateKeyFile` | | The [admin credential](#admin-credential). |
| `LB_ADMIN_WRITES` / `admin.writes` | `off` / `false` | The scope allows writes. |
| `LB_WRITES` | `off` | Writes are on. |
| `LB_WRITES_PER_HOUR` | `30` | Rate limit of approved changes. |
| `LB_WRITES_DB` | state directory | The change store, an absolute path. |

## Commerce Optimizer (catalog views)

`LB_API=optimizer` (or `api: optimizer` on a YAML scope) points a scope at an Adobe Commerce Optimizer **catalog
view** instead of a data space, website, store and store view. Everything here comes from public documentation and
has not been checked against a live service yet (see `docs/RESEARCH.md`).

| Setting (env / YAML) | Meaning |
|---|---|
| `LB_OPTIMIZER_TENANT_ID` / `tenantId` (required) | The tenant (instance) id. It goes into the URL path, so it must be letters, digits and hyphens, up to 64 characters. |
| `LB_OPTIMIZER_VIEW_ID` / `viewId` (required) | The catalog view id, sent as `AC-View-ID`. |
| `LB_OPTIMIZER_REGION` / `region` | Closed list; today only `na1` (the default). |
| `LB_ENVIRONMENT` / `environment` | `production` (host `na1.api.commerce.adobe.com`) or `sandbox` (host `na1-sandbox.api.commerce.adobe.com`). |
| `LB_OPTIMIZER_PRICE_BOOK_ID` / `priceBookId` | Optional, sent as `AC-Price-Book-ID`. Without it the service uses its default price book. |
| `LB_OPTIMIZER_POLICIES` / `policies` | Optional policies as `Brand=Acme,Line=Outdoor` (YAML: a mapping). Each is sent as an `AC-Policy-{name}` header. Names come from configuration only. |

```yaml
scopes:
  shop-eu:
    api: optimizer
    environment: sandbox
    tenantId: my-tenant
    viewId: my-view
    priceBookId: wholesale
    policies: { Brand: Acme }
```

- **Public views only.** A public view needs no key, so none is sent. A private view needs a signed token, which is
  not supported: `LB_API_KEY`, a token or a private key on an optimizer scope fails startup with a message, and so do
  the data space, store code and customer group settings (in YAML, the same keys in `defaults` are ignored for an
  optimizer scope).
- **No customer group.** The view, price book and policies take its place. `customer_group` and `customer_groups`
  are refused with `LB_INPUT_INVALID` on an optimizer scope.
- **Tools.** `whoami`, `search_products`, `get_facets`, `get_product`, `get_product_variants` (with `refine`) and
  `list_search_attributes` run on an optimizer scope. A `category_path` must be a URL path such as `men/tops`: it is
  used as given (names are not resolved). `list_categories`, `get_search_suggestions`, `check_search_queries`,
  `diagnose_product_visibility`, `diagnose_facet`, `scan_listing_quality` and `compare_search_scopes` answer
  `LB_INPUT_INVALID` "not available for this API kind" without sending a request.
- The response cache keeps views apart: view, price book, policies, tenant, region and environment are part of its key.

## Customer group names

Live Search knows customer groups by number (or by the SHA-1 hash of the number). Names make comparisons readable:

```sh
LB_CUSTOMER_GROUP_NAMES="0=Guest,1=General,2=Wholesale"
```

```yaml
defaults:
  customerGroupNames: { 0: Guest, 2: Wholesale }   # a scope's own names are added to these and win on a clash
scopes:
  b2b:
    customerGroup: 2
    customerGroupNames: { 2: Trade }
```

A key is a numeric group id or a 40-character SHA-1 hash (a name given for an id also applies to that id's hash). A name
is 1-40 characters: letters, digits, spaces and `. _ - & ( ) ' / +`, starting with a letter or digit; control
characters and markup characters are refused at startup. At most 50 names per scope. Output shows `Wholesale (group 2)`
when a name is known and `group 2` otherwise; a hash is never shown alone (`hash da4b923…`). `whoami` lists the name of
each scope's group. Names are your configuration, not catalog data.

## Storefront links

With a storefront URL set for a scope, results carry links so people can check what the tool saw. Without one there are
no links. Links are text we build; the server never opens them.

```sh
LB_STOREFRONT_URL=https://shop.example.com
```

```yaml
scopes:
  french:
    storeViewCode: fr
    storefrontUrl: https://shop.example.com/fr
    storefrontSearchPath: "recherche?q={phrase}"
```

- **URL**: absolute `https` (plain `http` only for `localhost`, `127.0.0.1`, `[::1]`), no user name or password, no
  query or fragment. A trailing slash is dropped.
- **Patterns**, relative to the URL (no leading `/`, no `//`, no `..`; letters, digits and `. _ ~ - / ? = & % { }`):

  | Link | Placeholders | Default | Common alternatives |
  |---|---|---|---|
  | product page | `{url_key}`, `{sku}` (one at least) | `{url_key}.html` | `{url_key}` (no suffix), `products/{url_key}/{sku}` |
  | search results | `{phrase}` (required) | `catalogsearch/result/?q={phrase}` | `search?q={phrase}` |
  | category page | `{category_path}` (required) | `{category_path}.html` | `{category_path}` (no suffix), `c/{category_path}` |

  The defaults are those of a standard commerce storefront; headless storefronts usually differ, so check one real
  page before you rely on a link. `whoami` shows the patterns in use.
- **Values** are URL-encoded (per path segment for `{url_key}` and `{category_path}`), so a value cannot add a host,
  markup or a line break. A product URL from Live Search is used as it is only when it is on the configured storefront's
  origin; otherwise the link is built from the product's URL key, or left out.
- **Where links appear**: `search_products` (search page, category page, a link per row), `get_product` and
  `diagnose_product_visibility` (product page, plus search and category pages in the diagnosis), in
  `structuredContent` as `links` (and `storefrontUrl` per search row). The text of a result mentions only the search page
  link (made from your phrase) and a category page link made from the category path you passed. Links built from
  catalog text (product pages, a category path resolved from a name) stay in structured content.

## Client snippets

`npx -y livesearch-bridge config snippet <claude-code|claude-desktop|cursor|vscode>` prints a ready block with
placeholders. VS Code's snippet prompts for the key as a password input.

## Team server (`livesearch-bridge serve`)

`serve` runs the same tools over HTTP for a team: `POST /mcp/{workspace}`, Streamable HTTP, stateless, with a device
token (`Authorization: Bearer lbt_...`). Storefront keys live in the database, sealed with the master key; the
stdio settings above (`LB_API_KEY`, `LB_CONFIG`, ...) are refused in this mode. Settings are environment variables;
an unknown `LB_*` name stops the server from starting.

| Variable | Default | Meaning |
|---|---|---|
| `LB_MASTER_KEY_FILE` / `LB_MASTER_KEY` | (required, one of them) | Base64 or base64url of 32 random bytes (`openssl rand -base64 32`). **Prefer the file** (or a Docker secret): an environment variable shows in `docker inspect` and in the process environment, and the server warns when the file is readable by group or other (POSIX; use mode 0600 or 0400). Several keys, comma or newline separated: the first seals, all open (rotation). The file form reads one key per line. Never both. Errors name the position of a bad key, never its text. |
| `LB_DB_PATH` | `./livesearch-bridge.db` | SQLite file (created with mode 0600, WAL). One server process per database. |
| `LB_SERVE_HOST` / `LB_SERVE_PORT` | `127.0.0.1` / `8787` | Listen address. A non-loopback host without `LB_SERVE_ALLOWED_HOSTS` logs a warning. |
| `LB_SERVE_ALLOWED_HOSTS` | `localhost`, `127.0.0.1`, `[::1]` with the port | `Host` header values accepted, lower case, with the port unless it is the default for the scheme. Anything else gets `403` (DNS rebinding). `/healthz` ignores this check. |
| `LB_SERVE_ALLOWED_ORIGINS` | none | Browser origins accepted (`https://app.example`). A request with any other `Origin` header gets `403`. No CORS headers are ever sent. |
| `LB_TRUST_PROXY` | `false` | `true`: the client address (for the failed-login throttle) is the last `X-Forwarded-For` hop, if that is a valid IP address (otherwise the connection address is used). IPv6 clients are counted by their /64. **Never set it without a proxy in front** that sets the header: a client could then choose its own address. |
| `LB_AUDIT_RETENTION_DAYS` | `90` | Audit rows, daily usage counters and per-tool counters older than this are deleted at startup and every 6 hours, together with sessions, login transactions and setup codes that can no longer be used (on a Cloudflare Worker, every hour, until none are left or the run's budget is spent; see ADR-0016 for how this relates to D1's limits). |
| `LB_RATE_LIMIT_PER_MINUTE` | `120` | MCP requests per minute per device token (a burst up to one minute's worth is allowed); per user it is twice this. A request costs one unit, or one per `tools/call` when it carries more (a JSON-RPC batch); a batch of more than 10 messages gets `400`. Over the limit: `429` with `Retry-After`. |
| `LB_CREDENTIAL_RATE_LIMIT_PER_MINUTE` | `600` | Upstream requests per minute per storefront key (stored credential, or the key of a pass-through request), counted over every user of it. Over the limit the tool call fails with `LB_UPSTREAM_RATE_LIMITED` and a hint with the seconds to wait. |
| `LB_CALL_BUDGET` | `100` | Server ceiling on the upstream requests of one tool call. It defaults to the core hard limit (100) and this variable can only lower it. A workspace (default 20) or grant can be set up to the ceiling and never above it. |
| `LB_CONCURRENCY`, `LB_CACHE`, `LB_TASKS`, `LB_APPS`, `LB_LOG_LEVEL`, `LB_LIMITS_*` | as above | Same meaning as on stdio. Logs go to stderr as JSON lines. |

Every request gets an `X-Request-Id`. The access log (one line per request on stderr) holds method, path without the
query, status, duration and that id: never tokens, bodies or keys. Bodies over 1 MiB get `413`. Every response has
`X-Content-Type-Options: nosniff`; `/mcp/*` and `/admin/*` responses have `Cache-Control: no-store`. `/readyz` checks
that the stored keys really open with the master keys (not only that their key ids are known).

### Sign-in and the panel (`serve` and the Worker)

Browser sign-in (ADR-0017) is **off** until `LB_PUBLIC_URL` and at least one provider (or token sign-in) are set. Without
them there is no `/auth` and no `/admin` page: only the device-token surfaces exist. The same names work on `serve`
(environment) and on a Worker (variables and secrets). The three client secrets are secrets: use a Worker secret on
Cloudflare, and on `serve` either the variable or a file with `LB_..._CLIENT_SECRET_FILE` (mode 0600; never both). A
wrong or half-set group fails the start and names the setting, never its value.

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
| `LB_OAUTH` | `off` | `on`: serve the OAuth 2.1 authorization server for MCP clients (ADR-0019). Needs `LB_PUBLIC_URL` and a sign-in method. See [OAuth](oauth.md). |
| `LB_OAUTH_CLIENT_METADATA_HOSTS` | empty | Hosts allowed to serve client ID metadata documents: comma-separated exact host names (optional `:port`), or `*` (any public host; on `serve` a host resolving to a private address is refused). Empty: CIMD off. Refused while `LB_OAUTH` is off. |

Callback URLs to register at the provider are the ones in the table. See [Managing the team server](admin.md#signing-in-to-the-panel)
for the first owner and the setup code, and [OAuth](oauth.md) for connecting claude.ai, the mobile apps and other OAuth
clients. Dynamic client registration is not a variable: an owner switches it in the panel.

**Workspace limits.** A workspace has a per-call budget and an optional daily quota of upstream requests (UTC day,
counted in the database, and enforced atomically). When the quota is used up a tool call fails with `LB_BUDGET_EXHAUSTED`;
`whoami` shows the workspace, the effective call budget, the quota and today's use, the environment id and store codes,
but not the storefront key's hint.

**Grant quotas.** A grant can carry its own daily quota (`--daily-quota N`, or the grant's page), counted next to the
workspace's: a request must fit both, and a request one of them refuses counts against neither. Without a grant quota the
use of tool calls is still counted, so one set in the afternoon includes the morning's calls (resource reads and
argument completion count for the person only while a grant quota is set). The count belongs to the person in that
workspace, not to the grant: removing a grant and giving it again does not restart the day. `whoami` shows the grant
quota and your use today next to the workspace's.

**Tools the budget hides.** A tool whose declared cost (the most upstream requests one call can make) is above the
effective call budget is not offered. `whoami` lists those tools by name (`hiddenByBudget`, and a note), on stdio and on
the team server alike, so a missing tool has a stated reason. The effective budget is the smallest of the workspace
budget, the grant budget and the server's `LB_CALL_BUDGET`, and on a Cloudflare Worker also of what one HTTP request may
spend (below).

**On a Cloudflare Worker** (`LB_PLAN`, ADR-0016; the Cloudflare guide of P4-10 will absorb this). `LB_PLAN=free` (the
default) or `paid` sets the ceilings of every per-call setting; a larger value fails the boot instead of being clamped.

| | `free` | `paid` |
|---|---|---|
| Upstream requests per HTTP request, shared by all the calls of a JSON-RPC batch | 30 | 900 |
| `LB_CALL_BUDGET` ceiling (the default is the ceiling; Free's 8 hides `check_search_queries` and `diagnose_product_visibility`) | 8 | 100 |
| `LB_CONCURRENCY` ceiling (default 5, or the ceiling if lower) | 4 | 6 |
| `LB_LIMITS_TIMEOUT_MS` ceiling | 15000 | 20000 |
| Response cache size (`LB_CACHE_MAX_BYTES` may only lower it; at least 1 MiB) | 16 MiB | 32 MiB |

The first row is lower than the platform's external subrequest limit because the server also writes to D1 and D1 allows
50 queries per invocation on the Free plan (the arithmetic is in ADR-0016). When a batch asks for more, the calls after
the limit fail with `LB_BUDGET_EXHAUSTED` and a hint to send them in another request; send big checks
(`check_search_queries` with many phrases) one per request on Free. Every tool fits the Free preset, so none is hidden
on a default Free Worker.

The response cache lives for the life of a Worker isolate, which has 128 MB in all; that is why its size is a fraction
of it and can be lowered with `LB_CACHE_MAX_BYTES` (a number of bytes). `serve` keeps 128 MiB. Values in Wrangler
`vars` may be JSON numbers (`"LB_CALL_BUDGET": 7`) or strings; an array or an object fails the boot, naming the setting.
`LB_BOOTSTRAP_SECRET` must be at least 43 characters and generated (256 bits as base64url); a shorter one fails the
boot. The cron trigger runs hourly: it purges the audit log (until none is left or its budget is spent) and re-seals
credentials after a master key rotation. To rotate the key on a Worker: put the new key first, deploy, wait for the
old versions to drain, let the cron re-seal (`job.rotate-keys remaining=0`), and only then remove the old key.

**Audit.** One row per tool call: time, request id, user, token, workspace, scope names, tool, the names of the
arguments that were given (never values), upstream requests, duration and outcome. See ADR-0015.

### Pass-through workspaces

A workspace in `pass-through` mode stores no key: each request carries its own, and nothing is stored or logged. A device
token is still required. The request headers are checked like configuration; a bad one gets `400` naming the header (never
its value):

| Header | Required | Default |
|---|---|---|
| `LB-Api-Key` | yes | storefront API key, 8 to 512 visible ASCII characters |
| `LB-Environment-Id` | yes | data space id |
| `LB-Environment` | no | `production` (or `sandbox`) |
| `LB-Api` | no | `catalog-service` (or `search`; Commerce Optimizer is not available this way) |
| `LB-Website-Code` / `LB-Store-Code` / `LB-Store-View-Code` | no | `base` / `main_website_store` / `default` |
| `LB-Customer-Group` | no | `0` |

The audit row keeps only the first 8 hex characters of the key's fingerprint. The response cache never shares an entry
between two keys. A stored workspace ignores these headers.
