# Configuration

Settings come from environment variables (one scope) or a YAML file (several named scopes). Unknown `LB_*`
variables are rejected, so a typo fails loudly instead of being ignored.

## Environment variables

| Variable | Default | Meaning |
|---|---|---|
| `LB_ENVIRONMENT_ID` | (required) | Data space id (`Magento-Environment-Id`). Without it the server starts in setup mode with only `whoami`. |
| `LB_API_KEY` | (required) | Storefront API key (`X-Api-Key`): 8 to 512 visible ASCII characters. Never logged or shown; `whoami` shows the last 4 characters. When it (or `LB_ENVIRONMENT_ID`) is unset or empty, the server starts in setup mode with one tool that says what is missing. |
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
| `LB_GROUPS` | `core,search,catalog,diagnostics` | Comma-separated tool groups to offer. |
| `LB_CALL_BUDGET` | `20` | Most Live Search requests one tool call may make (max 100). Tools that need more are hidden. |
| `LB_CONCURRENCY` | `5` | Parallel requests per credential (max 25). |
| `LB_LIMITS_DEFAULT_ROWS` / `LB_LIMITS_MAX_ROWS` | `20` / `100` | Rows per call when `limit` is not given / at most. |
| `LB_LIMITS_RESPONSE_BYTES` | 4 MiB | Largest upstream response read. |
| `LB_LIMITS_TIMEOUT_MS` | `20000` | Per-request timeout. |
| `LB_LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error` (stderr). |
| `LB_CACHE` | `on` | `off` (any letter case) turns the response cache off. When on, attribute metadata and the category tree are reused for 10 minutes and identical searches for 30 seconds, per credential, scope and customer group; a result says in `_meta` when it used the cache and how old the entry was. |
| `LB_CONFIG` | | Path to a YAML file (below). With it, `LB_CUSTOMER_GROUP_NAMES`, `LB_STOREFRONT_*` and `LB_OPTIMIZER_*` are refused: set those per scope in the file. Responses with warnings are never cached. |
| `LB_SCOPE` | | With `LB_CONFIG`: which scope is the default. |

`LB_TEST_ENDPOINT` exists for this project's tests and only accepts a loopback URL.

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

Scope keys: `environmentId`, `apiKey`, `environment`, `api`, `websiteCode`, `storeCode`, `storeViewCode`,
`customerGroup`, `customerGroupNames`, `storefrontUrl`, `storefrontProductPath`, `storefrontSearchPath`,
`storefrontCategoryPath`. Any scope key may also sit in `defaults`. Top-level keys: `defaults`, `scopes`, `defaultScope`, `tools`, `groups`, `callBudget`.

Tools take `scope: "wholesale"` to use a named scope and `customer_group: "2"` to override the group for one call.
`compare_search_scopes` compares two or three of them, or two or three customer groups of one scope
(`customer_groups: ["0", "2"]`, optionally with `scope`; give either `compare` or `customer_groups`, not both).
`get_product` also takes `customer_groups` (two or three) and returns price and availability per group, one request
per group.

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
