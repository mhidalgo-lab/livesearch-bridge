# livesearch-bridge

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
