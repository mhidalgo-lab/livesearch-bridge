# livesearch-bridge

## 0.11.0

### Minor Changes

- 7135eff: Incomplete answers from Live Search are reported as unknown instead of as a definite result:
  
  - `diagnose_product_visibility` and `diagnose_facet` no longer report "not indexed" or "no facet" when the result did not
    come back.
  - `check_search_queries` has a new query status `unknown`, a count `unknown`, and `expected[].unknown`.
  - `compare_search_scopes` and `check_search_queries` count products that came back empty, so the ones after them keep their
    real position. `compare_search_scopes` shows `?` where an incomplete answer cannot tell.
  - `whoami` says `incomplete` when Live Search answers without a usable result.
  - Missing attribute metadata or a missing category tree is an error, not an empty list.
- a5dcc80: Security: an open project folder could run its own program with your keys. MCP clients start the server in that folder, and
  `npx` runs what the folder brings along (`node_modules/.bin`, `.npmrc`). The Claude Code plugin and the Agent Plugins
  `mcp.json` now start it from the plugin's folder, and `config snippet` prints entries that start the installed program (a team
  server in Claude Desktop still uses `npx` for `mcp-remote`).
  
  **Change the entries you added by hand:** run `npm install -g livesearch-bridge`, then use `livesearch-bridge` as the command,
  without `npx` and its arguments, or print the entry again with `livesearch-bridge config snippet <client>`.
  `livesearch-bridge doctor` now warns about entries that need it. Plugin users update the plugin; if you set the admin private
  key file as a relative path, make it absolute.
- a9c220a: Search quality monitors:
  
  - A webhook notification that cannot be delivered is tried again for a day, also after a restart. It was dropped after
    three attempts. A receiver may get one twice, with the same `LB-Webhook-Id`.
  - A monitor that stops checking (runs that fail in a row, or a pause) is reported, and again when it is back: a new webhook
    type `monitor.health` and a new field `health`. `list_monitors` and the admin API show `missedRuns`.
  - The database moves to schema version 14. Back it up first: an older version does not open it afterwards.
- 7135eff: On the team server, reading the scope list, or the attributes or categories of a scope, as an MCP resource writes an audit
  row (`resource.scopes`, `resource.scope-attributes`, `resource.scope-categories`) and counts in the usage figures.

### Patch Changes

- bfc1422: Category merchandising rules, from testing real writes:
  
  - `get_merchandising_rule` finds a category rule by its URL path. It takes one more request (at most 2).
  - The approval preview of `set_category_rule` and `delete_category_rule` shows the products of the category page; it was
    empty on real stores. The approval names the category by its URL path.
  - `list_merchandising_rules` with category rules works on stores with many thousands of categories.
  - `list_categories` names its own argument, `parent_path`, when it resolved a category name.
- 7100dd7: - `compare_search_scopes` no longer reports a product as "only there" when the other list was cut before its end. Such a
    product has a cell like `>20` and is counted in the new `totals[].unconfirmed`; `onlyHere` holds what is certain.
  - The `compare-search-scopes` prompt asks for more results before it calls a product missing.
  - The `investigate-facet` prompt and `diagnose_facet` no longer say that the facet configuration cannot be read when an
    admin credential allows it.
- Dependency updates since 0.10.0:
  
  - `@hono/node-server` 2.1.13 → 2.2.0
  - `hono` 5.0.1 → 5.0.6
- a42e0d5: Fixes from testing against a real data space:
  
  - Category facet buckets now have their count, name and id (`get_facets`, `search_products`), and `diagnose_facet` no
    longer says that a category "has no bucket" when it has one. Categories that share a URL path are explained.
  - `scan_listing_quality` can report products with the wrong visibility on Catalog Service. It takes one more
    request (at most 7).
  - `explain_query_rules` finds synonym groups for a word inside a longer phrase.
  - A category name that several categories with the same path share is accepted instead of refused as ambiguous.
  - `structuredContent` has the resolved `category` when `category_path` was a name.
  - `whoami` shows for every scope whether writes are allowed.
  - `get_product` shows attributes with a value first, and tools without paging no longer suggest `nextCursor`.
- 5f2df37: Security: an RSA admin private key of fewer than 2048 bits is refused, with a message that says so, at start on stdio and
  when it is stored, imported or used on a team server. Create a new Services Connector key pair if yours is smaller.
- 2cd33bc: `get_product_variants` no longer says that a product is not configurable when it has options but no variants in the
  scope. The note names the possible reasons and how to tell them apart.

## 0.10.0

### Minor Changes

- b564a3f: Versioning, support and deprecation policy (`docs/guide/versioning.md`): what applies before 1.0 and what 1.0 will promise, with upgrade notes (`docs/guide/upgrading.md`). A
  deprecated setting, configuration key or option is now announced when stdio, `serve` or a Worker starts and by
  `doctor`, by name and never with its value. Nothing is deprecated yet.

### Patch Changes

- d677ff2: Security: a very long run of spaces in a catalog value no longer slows the server down (the formatting took quadratic time,
  so one value could hold a team server for seconds or more). Upgrade team servers. Text from the catalog now loses every
  invisible character except the few that flags, emoji and Japanese names need. A key pasted in the wrong place of
  `LB_CONFIG` is no longer quoted in the error, log redaction covers master keys and more header forms, and each resource
  read or completion in a batch counts against the rate limit. `list_synonyms` with `term` no longer fails on an empty term,
  and storefront links work for IPv6 hosts.
- 707b80b: Hardening from property-based tests of every parser. Text from the catalog is cleaned inside nested JSON values too and is always well-formed Unicode. A malformed cursor, a half character in a search phrase and an empty synonym term no longer end in an internal
  error. A YAML error in `LB_CONFIG` names the line and the problem without quoting the file. Storefront path patterns with
  an encoded dot segment (`%2e`) are refused at startup. Log redaction also covers OAuth tokens, setup codes, webhook
  secrets and `Basic` credentials.

## 0.9.0

### Minor Changes

- b695a48: Search quality monitors on the team server (`serve` and the Worker): a saved `check_search_queries` input runs on a
  schedule in one workspace scope, reports when a query starts or stops failing, and can call a signed webhook on a host
  listed in `LB_WEBHOOK_HOSTS`. Managed with `admin monitors`, the panel or `/admin/v1/monitors`; read with the new
  `list_monitors` and `get_monitor_history` tools. The Worker configuration gains a second cron trigger (every 5 minutes), and one HTTP request on the Free
  plan may make 28 upstream requests in total (30 before).
- c733459: `admin scopes export` and `admin scopes import` move scopes between a YAML file, `serve` and a Worker. Keys leave only
  from the local database, in a bundle encrypted with a passphrase; a server never returns one. Imports are all or
  nothing, refuse existing names without `--replace`, and never allow writes (ADR-0026).
- 92eb7dc: Without credentials, stdio now lists every tool, prompt and resource your settings select, so clients and registries can
  inspect the server; each call answers `LB_CONFIG_MISSING` with what to set, and nothing is sent. Before, only `whoami`
  was listed. A malformed setting now stops the start even when a credential is missing.
- 86a89e4: `doctor --remote <workspace URL>` checks a team server with the token in `LB_REMOTE_TOKEN`: reachability, the token, and
  the tools and scopes it is granted, with a different exit code for each kind of failure.
- 0a6d6f5: `check_search_queries`, `scan_listing_quality` and `compare_search_scopes` run as MCP tasks for clients that declare the
  Tasks extension: progress by polling, cancel, and the same result, limits and audit row as a plain call. `LB_TASKS=off`
  turns it off. Adds a database migration on `serve` and the Worker.
- 92eb7dc: stdio can read the storefront and admin API keys from the OS keychain (`LB_API_KEY_KEYCHAIN`,
  `LB_ADMIN_API_KEY_KEYCHAIN`, or `apiKeyKeychain` in `LB_CONFIG`), with `secret-tool`, `security` or Windows PowerShell,
  falling back to the environment. `doctor` says where each key came from.
- c8444bf: Team server: a grant can carry its own daily upstream-request quota, next to the workspace's. Usage is shown per person:
  everybody sees their own, owners and administrators everyone's (panel, `GET /admin/v1/usage/users`, `admin usage`).
  `whoami` shows the grant quota. Database migration 11 (ADR-0026).
- 4b8a0aa: Opt-in OpenTelemetry: set `LB_OTLP_ENDPOINT` (and `LB_OTLP_HEADERS` for authorization) to send traces, metrics and logs
  of tool calls and upstream requests over OTLP/HTTP, from stdio, `serve` and the Worker. Off by default; the standard
  `OTEL_*` variables are not read, and no arguments, catalog text, keys or names of your deployment are sent. See
  `docs/guide/telemetry.md`.
- d0fac43: Clients that render MCP Apps can show facet counts, rank comparisons and query check reports as accessible charts.
  `LB_APPS=off` turns it off; other clients see no change.

### Patch Changes

- 3f19bee: Releases run in the workflow shared by the bridge servers. The Docker image and the release files are now signed by
  `mhidalgo-lab/bridge-release`: verify them with the commands in the Docker guide. A GitHub Release also carries an SBOM,
  checksums and its provenance.

## 0.8.0

### Minor Changes

- 76cf067: Team server: people who hold the `admin` or `writes` group are managed by owners only. An administrator could create an
  access token for such a person, or change their email or sign-in, and so read admin data as them. Administrators can still
  disable them and revoke their tokens. A token issued from now on by somebody who is neither its user nor an owner does not
  carry these groups.
  
  - **When a grant first gives a person `admin` or `writes`,** their sessions, connected apps, linked sign-ins and tokens
    issued by others (or before this version) end. They sign in again with the email the owner sees on the grant screen.
  - **Unlinking a sign-in** now ends the sessions it opened.
  - **After upgrading:** tokens of people who already hold `admin` keep working, whoever issued them, because earlier
    versions did not record it. If an administrator who is not an owner may have issued one, revoke it.
- 156d568: The Claude Code plugin has the settings **Writes**, **Admin writes**, **Writes per hour** and **Change store file**,
  empty (off) by default, and its skills say how to treat write tools: propose only what was asked, preview with
  `dry_run` when unsure, and never repeat a change whose outcome is unknown.
- 156d568: Opt-in writes on stdio (ADR-0021): the `writes` group proposes changes to synonyms and merchandising rules, and a
  person approves each one through an MCP elicitation. A client without elicitation only gets a preview.
  
  - **Four switches, all off by default:** `writes` in `LB_GROUPS`, the admin key pair, `LB_ADMIN_WRITES=on` (or
    `writes: true` in a scope's `admin` block) and `LB_WRITES=on`. With only some of them, a startup warning names the
    missing ones.
  - **New settings:** `LB_WRITES`, `LB_ADMIN_WRITES`, `LB_WRITES_PER_HOUR` (default 30) and `LB_WRITES_DB`. Changes are
    kept for 90 days in a local SQLite file under your state directory (directory 0700, file 0600), so they can be
    listed and undone.
  - **doctor** reports the switches and the change store.
  
  See `docs/guide/writes.md`.
- 76cf067: Opt-in writes on the team server and the Worker (ADR-0021): an owner allows writes per scope, names the `writes` group in
  a grant and sets the workspace's write policy. A person approves each change on its page in the panel
  (`/admin/changes/{id}`) with a recent sign-in, or a second person where the policy asks for one. An owner can let the MCP
  client's prompt count too, which makes an access token equal write access. `LB_WRITES_PER_HOUR` (default 30) limits
  writes for the whole deployment. The database gets migration 10.

### Patch Changes

- 04b55ae: `list_synonyms` and `explain_query_rules` read a synonym group's kind from its type. An equivalent group that also has an anchor was reported as `one_way`, and `explain_query_rules` missed it when the phrase was one of its terms.

## 0.7.0

### Minor Changes

- c2d90cd: Add optional admin deep links. Set `LB_ADMIN_URL` (or `adminUrl` per scope in the configuration file, or on a scope of the team server) to the https address of the Commerce admin, and the admin tools add links to the Live Search admin pages for synonyms, search rules, category rules and facets, and to a search rule by id, in their structured content. Links are built from the configured URL and fixed paths only; an upstream id is encoded as one path segment. The page paths are best effort and not yet verified against a live admin. Without the setting nothing changes.
- c2d90cd: Add `get_facet_config` to the opt-in `admin` group: the facets configured in the Live Search admin, their order and type, compared with attribute metadata. `diagnose_product_visibility` and `diagnose_facet` now also read admin data (a hiding or burying merchandising rule, a missing facet configuration) when the caller holds the admin group and the scope has an admin credential; otherwise their output and requests are unchanged. Their declared costs rise to 10 and 8 requests (worst case, with admin).
- c2d90cd: Add three admin-group tools: `list_merchandising_rules` and `get_merchandising_rule` read search and category rules (conditions, pin/bury/boost/hide actions, schedule, status), and `explain_query_rules` explains which rules and synonyms a phrase triggers beside the live result ranks.
- c74ffe4: Team server: who reads admin data is now the owner's alone. A grant with no groups (`groups: null`) now means every group of the workspace except `admin`, so people with an existing all-groups grant do not get the admin tools when an owner turns the `admin` group on; the owner names `admin` in a person's grant to give it (existing grants that named it keep it). Administrators get 403 when they give or change a grant that has the admin group, change the scopes of a workspace that has it (or add or remove a scope that has an admin key pair), or delete such a scope; they can still manage everything else. An admin API key equal to the storefront API key is refused (configuration load, attaching, rotating), and the admin key pair check is limited to one every two seconds per credential.
- c2d90cd: Add four MCP prompts for merchandising questions (`explain-product-ranking`, `review-merchandising-rules`, `review-search-performance`, `audit-facet-config`), offered only to callers who hold the admin tools they use, so the prompt list of everyone else is unchanged. The Claude Code plugin gains settings for tool groups and the admin key pair (all empty by default, which leaves the admin group off), a `/ls-merch` command and skill guidance for the admin tools. New guide: `docs/guide/admin-tools.md` (the risk of the key pair, setup on stdio and the team server, the gateway, troubleshooting the opaque 403, rotating a leaked key).
- c203074: New opt-in `admin` tool group: read-only tools over the Live Search admin API (ADR-0020). They use the store's
  Services Connector key pair, an API key and an RSA private key in PKCS#8 form, to sign each request with a
  short-lived JWT. The key pair can write and can reach every data space of its Commerce project, so the bridge
  enforces the limits itself: it sends queries only, and the environment id comes from configuration, never from a tool
  argument.
  
  - **stdio:** set `LB_ADMIN_API_KEY`, `LB_ADMIN_PRIVATE_KEY_FILE` and `LB_ADMIN_GATEWAY` (`production` or `sandbox`),
    or `admin: { apiKey, privateKeyFile, gateway }` per scope in a config file, and add `admin` to `LB_GROUPS`.
  - **Team server:** a new credential kind, `admin-key-pair`, sealed like storefront keys. Only an owner can store,
    replace, delete or attach it, or enable the `admin` group on a workspace. It is refused in pass-through
    workspaces and member personal scopes, and every change is audited. Storage migration 9 adds it.
  - **whoami** reports whether each scope has an admin credential and its gateway, and names the admin tools a caller
    does not get and why.
  
  See `docs/guide/admin-tools.md`.
- c2d90cd: Add `list_synonyms` and `get_search_performance` to the opt-in `admin` group (they need an admin credential on the scope). `list_synonyms` lists the synonym groups of a store view (`one_way` or `equivalent`), filterable by term and paged. `get_search_performance` reports search analytics for a date window (`to` excluded; default the last 30 full days): totals, most shown products, zero-result phrases and most frequent phrases, as the service gives them.

### Patch Changes

- c74ffe4: Admin tools: `diagnose_product_visibility` now judges merchandising rules exactly like `explain_query_rules` (preview and default rules, unreadable timeframes and empty or unknown conditions are unknown, SKUs compare ignoring case and width) and reports an unknown check instead of a pass or a fail. Rule timeframes are read the same everywhere: a time without a zone is UTC on every runtime, a date-only end covers that whole day, and the end is inclusive. An empty condition value no longer matches everything. `get_facet_config` reports an incomplete read when the last page was full and the service gave no total. The scope in every tool's structured content shows only whether an admin credential is set and its gateway (no key hint). Admin links are restricted to a plain URL path and appear in structured content only. The admin client sends only documents made by `defineDocument`, and its token cache evicts the least recently used credential. `get_search_performance` and `list_merchandising_rules` describe their window and cost accurately.
- Dependency updates:
  
  - `@hono/node-server` 2.1.11 → 2.1.13
  - `@modelcontextprotocol/server` 2.5.0 → 2.6.0
  - `jose` 6.2.19 → 6.3.1 (bundled)

## 0.6.0

### Minor Changes

- 31d98a1: OAuth 2.1 for MCP clients (ADR-0019), off unless `LB_OAUTH=on`. With it on, `serve` and the Worker add the discovery
  documents (`/.well-known/oauth-authorization-server`, `/.well-known/oauth-protected-resource/mcp/{workspace}`) and
  `/oauth/authorize`, `/oauth/token` and `/oauth/revoke`. An MCP client that receives a 401 from `/mcp/{workspace}` can then
  sign its user in through the panel, show a consent page and get a token bound to that one workspace, with PKCE (S256)
  and refresh token rotation. Clients identify themselves with a metadata document URL from a host in
  `LB_OAUTH_CLIENT_METADATA_HOSTS`, or register at `/oauth/register` while an owner has opened registration. Access tokens
  last 1 hour; refresh tokens 30 days unused and 90 days at most; each user can have 10 connected apps. Device tokens keep
  working unchanged. On the Worker, OAuth needs the `RATE_LIMIT_OAUTH` and `RATE_LIMIT_OAUTH_REGISTER` Rate Limiting
  bindings (see `wrangler.jsonc`).
- cf9ddf6: Admin panel and API for OAuth (ADR-0019): "Connected apps" lets everyone see and disconnect the apps they connected; the
  "OAuth" screen and `/admin/v1/connections`, `/admin/v1/oauth/clients` and `/admin/v1/oauth/settings` let owners and admins
  list and disconnect apps, delete clients and (owners) open or close dynamic client registration. The audit log takes a
  `namePrefix` filter (`oauth.` for every OAuth action).
- d472523: OAuth hardening from the phase 6 security review (ADR-0019 amendments). A client registered at `/oauth/register` now
  waits for an owner's approval (OAuth screen, or `POST /admin/v1/oauth/clients/approve?id=…`) before anyone can connect
  it, and its consent page labels it "Unverified app". On `serve`, a client metadata host is resolved and refused unless
  every address is public, and the document is fetched from a checked address only. `redirect_uri` is now required at
  `/oauth/authorize` and `/oauth/token`. Unknown scopes are ignored (the grant is `mcp`). A token on a workspace its
  person can no longer reach gets `403 insufficient_scope`. Within 10 seconds of a refresh, one replay of the old refresh
  token gets a new pair instead of an error. Expired or revoked tokens no longer count against the failure throttle.
  Registration is also limited to 30 an hour from everyone together, and unused registered clients are removed after 1
  hour.

## 0.5.0

### Minor Changes

- 0ad03a4: Admin panel screens for owners and admins at `/admin`: credentials, scopes (with a "Test scope" button and a form that
  explains the store, store view and customer group codes), workspaces with their grants, users (roles, sessions,
  sign-in identities, setup codes) and device tokens. Lists are paged by keyset. New admin API: `POST
  /admin/v1/scopes/{id}/test` runs the whoami probe, `GET /admin/v1/tokens` lists tokens of all users, and the list
  routes for users, credentials, scopes, workspaces and grants take `limit` and `cursor` and answer `next` and `prev`
  (without them the full list is returned as before). Deleting a user now needs a recent sign-in when done from the panel.
- 23142f2: Audit and usage screens in the admin panel. **Audit** filters the log by user, workspace, tool or action name, kind,
  outcome (ok, errors only, or one error code) and day range, with paging and a row detail that shows argument names
  only. **Usage** shows calls and upstream requests per workspace and day against the daily quota, and per tool. New
  admin API routes `GET /admin/v1/usage` and `GET /admin/v1/usage/tools` (at most 90 days), and `GET /admin/v1/audit`
  accepts `name`, `outcome` and `errorsOnly`. A schema migration (version 6) adds the per-tool counters and the audit
  indexes; it runs on start-up. Per-tool rows are purged with `LB_AUDIT_RETENTION_DAYS`.
- a9a1722: Browser sign-in for the team server and the Worker. Set `LB_PUBLIC_URL` and a provider (Google, GitHub, Cloudflare
  Access or one generic OpenID Connect provider) and people can sign in at `/auth/login`; nothing changes while they are
  unset. The first owner binds a provider account with a one-time setup code (`livesearch-bridge admin setup-code`, also
  printed by `admin init` and by the Worker bootstrap; typed into `/auth/setup`, never in a URL). Sessions are
  `HttpOnly` cookies with 30 minute idle and 12 hour absolute limits, at most 5 per user, CSRF protection on every form
  and a recent sign-in for sensitive actions (`403 LB_ADMIN_REAUTH_REQUIRED` on the admin API). New admin API routes list
  and end sessions and identities, create setup codes and serve `/me/sessions`. New settings: `LB_PUBLIC_URL`,
  `LB_GOOGLE_*`, `LB_GITHUB_*`, `LB_CF_ACCESS_*`, `LB_OIDC_*`, `LB_LOGIN_ALLOW_EMAILS`, `LB_LOGIN_ALLOW_DOMAINS`,
  `LB_LOGIN_AUTO_PROVISION`, `LB_PANEL_TOKEN_SIGNIN`, `LB_SESSION_IDLE_MINUTES` and `LB_SESSION_MAX_HOURS`.
  The database migrates to schema version 5.
- 1bea6ac: The panel gets "My access" and "Connect" for every role. My access shows a person's workspaces and what they are offered,
  their device tokens (create an `mcp` token, shown once, and revoke), their sessions and their personal scopes. Connect
  gives the MCP address of a workspace and the configuration for Claude Code, Claude Desktop, VS Code, Cursor, Windsurf
  and other clients, with an optional token created for the snippet and shown once. Members can bring personal scopes with
  their own storefront key into a workspace that allows it (new workspace setting `memberScopes`, off by default, stored
  workspaces only): sealed, usable only by their owner, never readable by administrators, and covered by key rotation and
  by export and import. New admin API routes: `/me/grants`, `/me/tokens`, `/me/scopes`, `/users/{id}/member-scopes` and
  `/member-scopes/{id}`. The database migrates to schema version 7.
- d2503f9: Hardening of the panel API after an audit. Checks of a personal scope (create, change of configuration or key, test)
  now claim their slot atomically, so parallel requests make one upstream request, and are charged to the scope's and the
  user's rate-limit buckets (429 `LB_ADMIN_RATE_LIMITED`); a change that alters nothing no longer probes. Creating a user
  with an email, changing any email, and creating or changing a grant need a sign-in from the last 10 minutes. The caps of
  10 personal scopes and 20 live tokens hold under parallel requests. `GET /me/grants` and the unpaged workspace list use a
  fixed number of queries, the audit log returns a cursor only when another page exists, and users page by creation time
  then id.
- 322d931: Sign-in hardening: a token sign-in session ends with its token, anonymous sign-in requests are rate limited before
  anything is written, re-authentication fails closed without proof of freshness, and a Cloudflare Access session keeps the
  assertion's age. `admin export` and `import` now carry sign-in identities (older bundles still import). Dead sessions,
  login transactions, setup codes and daily usage rows are purged by the scheduled job and by `serve`. The Worker accepts
  the `LB_PUBLIC_URL` host next to `LB_ALLOWED_HOSTS`.

## 0.4.0

### Minor Changes

- 45ac9e3: `whoami` now names the tools the call budget hides (`hiddenByBudget` in its structured result and a note in the text), so a tool missing from the list has a stated reason. The same works on the team server.
- 0919ca7: Add `livesearch-bridge admin export` and `admin import` for moving a `serve` database to a Cloudflare Worker (or another
  empty database) without typing storefront keys again. `export` writes an encrypted bundle (AES-256-GCM under a fresh
  transfer key, written to a separate 0600 file or shown once on stderr); `import --url` sends it to the Worker's
  bootstrap endpoint, `import --local` writes an empty local database. Device tokens keep working and credentials are
  re-sealed under the target's master key. Secrets are read from files, the environment or a hidden prompt, never from
  arguments.

### Patch Changes

- 7fc2f6d: `admin export` now checks that the bundle and key file targets are free (and their folder exists) before reading the database, removes the key file if the bundle cannot be written, and says to stop `serve` while exporting and that tokens revoked afterwards come back as live. `admin import` reports how many device tokens were carried over and names `--url` in URL errors. The file-mode messages no longer claim mode 0600 on Windows.
- 9c63157: The team server (`serve`) does less work for each MCP request: a request that only calls tools now registers just the
  tools it calls, and prompt arguments are built with completion only for a `completion/complete` request. Answers are
  unchanged (an ungranted tool is still refused exactly like an unknown one, and `initialize` and `prompts/list` look the
  same); CPU per request drops by roughly a tenth to a fifth.
- 7833963: Audit rows and the daily usage total now count only the upstream requests that were actually admitted: an attempt
  refused by the request ceiling, the credential rate limit or the quota is no longer counted. A client address that is
  not an IP address is counted as `unknown` instead of by its text. `/readyz` reuses its result for 5 seconds. `admin
  import` (and `--local`) now refuses a bundle that breaks the admin API's rules (token lifetime, live token count,
  admin tokens, default scope, pass-through workspaces, optimizer scopes, grants outside their workspace). The key
  re-seal reports coherent counts (`checked` equals the sum of the others), and a purge bounded to zero chunks deletes
  nothing.

## 0.3.0

### Minor Changes

- 92106a1: Add team server management: `livesearch-bridge admin` (init, users, tokens, credentials, scopes, workspaces, grants, audit) against a local database or a remote server, `livesearch-bridge rotate-keys`, and the `/admin/v1` REST API with an OpenAPI document. Device tokens carry a scope: `mcp` tokens (agent configurations) reach `/mcp` only, `admin` tokens (owners and admins; `LB_ADMIN_TOKEN`) reach `/admin` only, and `admin init` prints one of each. Only owners and admins create tokens, the last-owner guard is atomic, `rotate-keys` verifies with a full scan before saying the old key can go, and a Commerce scope must reference a credential. Storefront keys are checked with one minimal search when saved and on demand, and are only ever read from a hidden prompt or stdin.
- 237beca: Add a signed multi-arch Docker image on GHCR (`ghcr.io/mhidalgo-lab/livesearch-bridge`) and a `healthcheck` command that the image uses as its HEALTHCHECK.
- 1ea3cff: Add `livesearch-bridge serve`, the team server: Streamable HTTP MCP at `POST /mcp/{workspace}` (stateless, both protocol eras) behind device tokens, with per-workspace tools and budgets, per-token, per-user and per-credential rate limits, a daily upstream quota, an audit log (argument names only), pass-through workspaces (`LB-Api-Key` and scope headers), `/healthz` and `/readyz`. Configured with `LB_MASTER_KEY`, `LB_DB_PATH`, `LB_SERVE_*`, `LB_RATE_LIMIT_PER_MINUTE` and related variables (docs/guide/configuration.md). In a workspace, `whoami` also reports the workspace, effective call budget, daily quota and today's use. Hardening: rate limits are charged per `tools/call` and a JSON-RPC batch is capped at 10 messages; the daily quota is enforced atomically; `X-Forwarded-For` is used only when the last hop is an IP address, and IPv6 clients are counted by /64; responses carry `X-Content-Type-Options: nosniff` and `/mcp/*`, `/admin/*` answers `Cache-Control: no-store`; `/readyz` checks that stored keys open; the server call-budget ceiling (`LB_CALL_BUDGET`) defaults to 100 and can only be lowered; `whoami` on the team server no longer shows the key hint; `serve` warns about a master key file readable by group or other.

## 0.2.0

### Minor Changes

- 8318fff: New `list_categories` tool: the category tree a customer group can browse, with paths, levels and child counts,
  filtered by parent, depth or text and paged over one capped request. Every `category_path` argument now also takes a
  category name or a partial path, resolved through the cached tree; several matches give `LB_AMBIGUOUS` with the
  candidates. A response cache (on by default, `LB_CACHE=off` to disable) reuses attribute metadata and the category
  tree for 10 minutes and identical searches for 30 seconds, per credential, scope and customer group; `_meta` reports
  cache hits and their age. Declared costs of `search_products`, `get_facets`, `compare_search_scopes` and
  `diagnose_product_visibility` rise by one for the category tree.
- 8e6fafd: New `check_search_queries` tool: runs up to 20 search phrases in one scope and customer group and reports, per
  query, the result count, zero-result flag, top SKUs, the rank of expected SKUs (`expect_skus`, `max_rank`),
  `min_results`, suggestions when nothing matches, and pass or fail, plus overall counts. Costs up to 20 Live Search
  requests (one per query, the category tree included); queries beyond the budget are reported as not run.
- 74cda30: A scope can now target a public Adobe Commerce Optimizer catalog view: `LB_API=optimizer` with
  `LB_OPTIMIZER_TENANT_ID`, `LB_OPTIMIZER_VIEW_ID` and optional `LB_OPTIMIZER_REGION`, `LB_OPTIMIZER_PRICE_BOOK_ID` and
  `LB_OPTIMIZER_POLICIES` (YAML: `api: optimizer`, `tenantId`, `viewId`, `region`, `priceBookId`, `policies`). No key is
  sent and private views are refused. `search_products`, `get_facets`, `get_product`, `get_product_variants`,
  `list_search_attributes` and `whoami` work on such a scope; tools that need a customer group, the category tree or
  Catalog Service-only queries answer `LB_INPUT_INVALID` ("not available for this API kind"). `doctor` and `whoami` show
  the kind and the view. Built from public documentation without a sandbox check.
- 40d0e09: `compare_search_scopes` takes `customer_groups` (two or three group ids or hashes) to compare customer groups of one
  scope, as an alternative to `compare`. `get_product` takes `customer_groups` too and returns price and availability
  per group, one row per group (its declared cost is now 3; one group still costs 1). New setting
  `LB_CUSTOMER_GROUP_NAMES` (`0=Guest,2=Wholesale`; `customerGroupNames` in the YAML file, per scope or in `defaults`)
  gives groups readable names in output and in `whoami`; a group is shown by name or id, never only as a hash.
- 370f5b5: Configuration checks from the phase 2 review. **Behaviour change:** with environment variables, an unset or empty
  `LB_API_KEY` or `LB_ENVIRONMENT_ID` now starts the server in setup mode (one tool that names what is missing) instead
  of a server whose every call fails with HTTP 403. An API key must be 8 to 512 visible ASCII characters. `LB_CACHE`
  accepts any letter case. With `LB_CONFIG`, the env-only scope settings (`LB_CUSTOMER_GROUP_NAMES`, `LB_STOREFRONT_*`,
  `LB_OPTIMIZER_*`) are refused instead of silently ignored. Network errors are logged by error name only.
- 2250c35: New `diagnose_facet` tool (diagnostics group): explains why a facet or a facet value is missing, empty or counted
  oddly for a phrase or category. It checks attribute metadata (filterable, sortable, numeric, with "did you mean" for
  close codes), whether the facet comes back and how many buckets it has, whether the value is among them, the count
  when filtering on the value against the bucket count, and the value a SKU carries and whether it is in the result
  set. Facet configuration is not readable with the storefront key; the tool says so. Takes `attribute`, `value`,
  `phrase`, `category_path`, `sku`, `scope` and `customer_group`; declared cost 6.
- 8ba88dc: Setup mode now also applies when the API key is missing or empty (for example an unfilled plugin setting), and the
  `whoami` setup message names what is missing. `doctor` reports which known MCP client config files (Claude Code,
  Claude Desktop, Cursor, VS Code) have a livesearch-bridge entry, whether its command looks right and whether the
  environment id and key are set (never their values), and compares pinned and plugin versions with the package
  version. The Claude Code plugin gains `/ls-status`, `/ls-audit` and `/ls-facet`, and its skills choose one server
  when several are connected.
- 1a14bb1: Four new prompts (`audit-search-quality`, `investigate-facet`, `compare-search-scopes`, `check-listing-quality`), each
  offered only when the tools it uses are available. Prompt and resource arguments now complete: scope names and
  customer groups from configuration, attribute codes and category paths from the cached metadata and category tree
  (no upstream request; a cold cache suggests nothing). New resources: `livesearch://scopes` (no keys),
  `livesearch://scopes/{scope}/attributes` and `livesearch://scopes/{scope}/categories` (first 1 000 rows, upstream text
  inside the untrusted-data envelope) and the references `livesearch://reference/sort` and `.../visibility`.
- d8d4d08: New `scan_listing_quality` tool: reads up to 5 pages of a phrase or category listing and reports products without
  catalog view data, without a price for the customer group, out of stock in the first 10 positions, without an image or
  URL, or visible in the wrong context, with counts and example SKUs. Facts the API does not return (the storefront
  endpoint has no product view, so no stock or visibility) are reported as unknown, never as fine. Costs up to 6 Live
  Search requests.
- 555164f: Add the `get_search_suggestions` tool (search popover: suggestions, related terms and up to 8 products for a partial phrase). `get_product_variants` with `refine` now lists the options still to choose and says whether the selection resolves to a sellable child (price, stock).
- 40d0e09: Optional storefront links. Set `LB_STOREFRONT_URL` (or `storefrontUrl` per scope in the YAML file) and
  `search_products`, `get_product` and `diagnose_product_visibility` return links to the product page, the search results
  page and the category page in `structuredContent`, and the search and category page links in their notes. Path
  patterns are configurable (`LB_STOREFRONT_PRODUCT_PATH`, `LB_STOREFRONT_SEARCH_PATH`, `LB_STOREFRONT_CATEGORY_PATH`).
  Links are built from the configured URL with encoded values, an upstream URL is used only on the same origin, and
  nothing is fetched. `whoami` shows the settings.

### Patch Changes

- dec7d6d: `doctor` reads client files with comments, trailing commas or a byte order mark (VS Code, Windows editors), says
  when an unreadable file may hide an entry, finds Claude Code project entries keyed with forward slashes or a
  resolved path, marks `${VAR}` references, skips anything that is not a regular file, and never echoes control
  characters from a client file.
- 16a1938: Fixes from the phase 2 review and security audit: attribute-code suggestions now sit inside the untrusted-data
  envelope instead of the hint; string values in `structuredContent` are cleaned like envelope text and `_meta` marks
  them as untrusted; responses with warnings are not cached and the cache counts estimated heap size; `whoami` always
  checks the connection upstream; `check_search_queries` runs every query that fits the budget and never stops the
  call on one query's internal error; a category value with a slash is never matched loosely; `compare_search_scopes`
  keeps columns apart when two groups share a name; `diagnose_facet` filters on the bucket's own spelling; storefront
  links stay under the configured base path and escape characters that break Markdown links.
- ff710d0: `scan_listing_quality` accepts `format` like the other tools that return rows.
- 22ef951: Clearer tool descriptions for `search_products`, `get_facets`, `list_search_attributes`, `get_product` and
  `diagnose_product_visibility`, so agents pick the right tool among the phase 2 additions.

## 0.1.0

### Minor Changes

- cb57f62: First release: a read-only MCP server for Adobe Live Search and Catalog Service over stdio. Tools to check the
  connection and configuration, search products, list facets and searchable attributes, read a product and its
  variants, diagnose why a product does not show, and compare results across scopes and customer groups. Configured
  through `LB_*` environment variables or a YAML file of named scopes; `livesearch-bridge doctor` checks the setup.
