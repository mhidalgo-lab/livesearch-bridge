# Troubleshooting

Start with `whoami` (in the assistant) or `livesearch-bridge doctor` (in a terminal, after `npm install -g livesearch-bridge`): both show the scope in
use and run one minimal search.

| Symptom | Likely cause | What to do |
|---|---|---|
| Every tool answers `LB_CONFIG_MISSING` | `LB_ENVIRONMENT_ID` or `LB_API_KEY` is not set or empty, or its [keychain entry](configuration.md#os-keychain) cannot be read (the message names which). In the plugin: its settings were left blank | Add them in the client's server config, or in the plugin's settings (`/plugin`), then restart the client |
| `doctor` warns that the plugin or pinned version differs from the package | The plugin and the npm package were updated separately | Update the older one so both match |
| Several livesearch servers are connected and answers mix scopes | The assistant picked a server by guess | Name the server or store in your question; the skills ask when it is ambiguous (`/ls-status` lists each) |
| `Unknown setting LB_…` at start | A misspelled variable | Use a name from [configuration](configuration.md) |
| `LB_INPUT_INVALID … not available for this API kind (optimizer)` | The scope is a Commerce Optimizer catalog view, which has no customer group, category tree or diagnostics | Use a catalog-service scope for that tool, or leave out `customer_group`; see [Commerce Optimizer](configuration.md#commerce-optimizer-catalog-views) |
| Optimizer scope: `LB_UPSTREAM_FORBIDDEN` or "Catalog view not found" style errors | A private view (not supported), or a wrong view id, tenant id or environment | `whoami` shows region, tenant, view id and the endpoint; check them in the Commerce Optimizer admin |
| Startup says a key does not apply to `LB_API=optimizer` | `LB_API_KEY`, `LB_ENVIRONMENT_ID` or a store setting is set next to an optimizer scope | Remove it: public catalog views need only tenant id and view id |
| `LB_UPSTREAM_AUTH` | Key and environment id from different projects, or a revoked key | Check both values in the Commerce Services Connector |
| `LB_UPSTREAM_FORBIDDEN` | Production key used with `LB_ENVIRONMENT=sandbox` or the reverse | Match `LB_ENVIRONMENT` to the key |
| Admin tools: `LB_UPSTREAM_FORBIDDEN` with no explanation, or `Authorization failed` | The admin gateway answers one opaque 403 for a wrong gateway, mismatched key pair, clock skew or a data space of another project | Follow [admin tools: when it does not work](admin-tools.md#when-it-does-not-work) |
| No admin tools in the list | Group `admin` is off, or no scope has an admin credential | `whoami` says which; see [admin tools](admin-tools.md) |
| No write tools in the list | One of the four switches is off, or the token was issued by an administrator, or the app was connected before writes were on | [The four switches](writes.md#the-four-switches); have an owner issue the token, or connect the app again |
| `LB_CONFLICT` on a write | Somebody changed the same list after the proposal | Nothing was written. Look at the current state and propose it again |
| A change is `unknown` | The write was sent, but the answer or the read-back did not confirm it | Check the current state before repeating it ([outcomes](writes.md#outcomes)) |
| Searches return 0 products but the store has some | Wrong store codes: `LB_STORE_CODE` must be the **store group** code; `LB_STORE_VIEW_CODE` the view code | Check the codes in *Stores › All Stores* |
| Items listed "without productView data" | View data not indexed for this store view, or wrong store view code | Check the store view code; check the catalog sync |
| A product shows for guests but not for a B2B buyer (or the reverse) | Customer-group permissions, shared catalogs or prices not exported for the group | `compare_search_scopes` or `get_product` with `customer_groups: ["0", "2"]` (one row per group; set `LB_CUSTOMER_GROUP_NAMES` to see names) |
| A product is in search but not on its category page | Visibility lacks *Catalog*, or the category path is wrong | `diagnose_product_visibility` with `category_path` |
| Recent catalog changes are not visible | Export/sync still running, or a cached response (responses carry no cache headers, so a client cannot tell or bypass it) | Wait and retry; check the sync status in the commerce admin |
| `LB_AMBIGUOUS: The category matches N categories` | `category_path` is a name that several categories share | Pass one of the candidate paths, or run `list_categories` with `contains` |
| A catalog change does not show up | The response cache keeps searches 30 s and metadata and categories 10 min | Wait, or start the server with `LB_CACHE=off` |
| `LB_INPUT_INVALID … Did you mean one of the suggestions in details?` | Filter on an attribute that is not filterable in search | `list_search_attributes`; mark the attribute filterable in search in the admin |
| A task is `failed`: "ran out of time" or "stopped before the task finished" | On a Cloudflare Worker a [task](tasks.md) has 25 seconds; or the process that ran it ended | Ask for fewer checks, or set `LB_TASKS=off` |
| `LB_CANCELLED` in the audit log or telemetry | The [task](tasks.md) was cancelled or ran out of time; no further request was sent | Nothing to do |
| `LB_UPSTREAM_RATE_LIMITED` | Too many requests | Wait; lower `LB_CONCURRENCY` |
| `LB_BUDGET_EXHAUSTED` | A call needed more requests than `LB_CALL_BUDGET`, the daily quota of the workspace or of your grant is used up, or (on a Cloudflare Worker) the calls of one batch together reached the per-request limit | Narrow the question, send the calls in separate requests, or raise the budget or quota |
| A tool is missing from the list | Its declared cost is above the call budget | `whoami` names the hidden tools (`hiddenByBudget`); raise the budget if the plan allows |

Logs go to stderr (`LB_LOG_LEVEL=debug` for more). They never contain the key. When you report an issue, include the
`whoami` output, which shows the codes but only the last 4 characters of the key, and remove anything you do not
want to share.

## Storefront links

| Symptom | Likely cause | Check |
|---|---|---|
| No links in results | No storefront configured for the scope | Set `LB_STOREFRONT_URL` (or `storefrontUrl` in the YAML scope); `whoami` shows it |
| A link opens a 404 page | The storefront uses other URL patterns, or the product's URL key differs from the one in the index | Set `LB_STOREFRONT_PRODUCT_PATH`, `LB_STOREFRONT_SEARCH_PATH` or `LB_STOREFRONT_CATEGORY_PATH` (`whoami` shows the patterns in use) |
| A product has no link, though others do | The product has no URL key and its URL is not on the configured storefront | Compare the `url` column with the configured storefront URL |
| The category page link is not in the text | It is built from a category path that came from the catalog, so it is only in `structuredContent.links` | Pass the category URL path yourself as `category_path`, or read `links` from the structured result |
