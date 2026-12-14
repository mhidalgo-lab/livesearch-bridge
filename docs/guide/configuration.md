# Configuration

Settings come from environment variables (one scope) or a YAML file (several named scopes). Unknown `LB_*`
variables are rejected, so a typo fails loudly instead of being ignored.

## Environment variables

| Variable | Default | Meaning |
|---|---|---|
| `LB_ENVIRONMENT_ID` | (required) | Data space id (`Magento-Environment-Id`). Without it the server starts in setup mode with only `whoami`. |
| `LB_API_KEY` | (required) | Storefront API key (`X-Api-Key`). Never logged or shown; `whoami` shows the last 4 characters. |
| `LB_ENVIRONMENT` | `production` | `production` or `sandbox`. Must match the key. |
| `LB_API` | `catalog-service` | `catalog-service` (all tools) or `search` (Live Search GraphQL; no variants). |
| `LB_WEBSITE_CODE` | `base` | Website code. |
| `LB_STORE_CODE` | `main_website_store` | Store **group** code (not the store view code). |
| `LB_STORE_VIEW_CODE` | `default` | Store view code. |
| `LB_CUSTOMER_GROUP` | `0` | Customer group id (hashed for you) or a 40-character SHA-1 hex. `0` is not-logged-in. |
| `LB_TOOLS` | all | Comma-separated tool names to offer. |
| `LB_GROUPS` | `core,search,catalog,diagnostics` | Comma-separated tool groups to offer. |
| `LB_CALL_BUDGET` | `20` | Most Live Search requests one tool call may make (max 100). Tools that need more are hidden. |
| `LB_CONCURRENCY` | `5` | Parallel requests per credential (max 25). |
| `LB_LIMITS_DEFAULT_ROWS` / `LB_LIMITS_MAX_ROWS` | `20` / `100` | Rows per call when `limit` is not given / at most. |
| `LB_LIMITS_RESPONSE_BYTES` | 4 MiB | Largest upstream response read. |
| `LB_LIMITS_TIMEOUT_MS` | `20000` | Per-request timeout. |
| `LB_LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error` (stderr). |
| `LB_CACHE` | `on` | `off` turns the response cache off. When on, attribute metadata and the category tree are reused for 10 minutes and identical searches for 30 seconds, per credential, scope and customer group; a result says in `_meta` when it used the cache and how old the entry was. |
| `LB_CONFIG` | | Path to a YAML file (below). |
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
`customerGroup`. Top-level keys: `defaults`, `scopes`, `defaultScope`, `tools`, `groups`, `callBudget`.

Tools take `scope: "wholesale"` to use a named scope and `customer_group: "2"` to override the group for one call.
`compare_search_scopes` compares two or three of them.

## Client snippets

`npx -y livesearch-bridge config snippet <claude-code|claude-desktop|cursor|vscode>` prints a ready block with
placeholders. VS Code's snippet prompts for the key as a password input.
