# livesearch-bridge

[![npm](https://img.shields.io/npm/v/livesearch-bridge)](https://www.npmjs.com/package/livesearch-bridge)
[![CI](https://github.com/mhidalgo-lab/livesearch-bridge/actions/workflows/ci.yml/badge.svg)](https://github.com/mhidalgo-lab/livesearch-bridge/actions/workflows/ci.yml)
[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/mhidalgo-lab/livesearch-bridge/badge)](https://scorecard.dev/viewer/?uri=github.com/mhidalgo-lab/livesearch-bridge)
[![OpenSSF Best Practices](https://www.bestpractices.dev/projects/18680/badge)](https://www.bestpractices.dev/projects/18680)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
[![M8ven Score](https://m8ven.ai/badge/mcp/mhidalgo-lab/livesearch-bridge)](https://m8ven.ai/mcp/mhidalgo-lab/livesearch-bridge?s=readme)
[![Livesearch Bridge MCP on mcprush](https://mcprush.com/badge/livesearch-bridge-mcp/score.svg)](https://mcprush.com/to/livesearch-bridge-mcp?ref=badge)

An MCP server that lets AI assistants search, inspect and diagnose an **Adobe Live Search** storefront catalog:
what shoppers see for a phrase or category, which facets and filters exist, what a product looks like to a given
store view and customer group, and **why a product does not show up**.

> **Unofficial.** livesearch-bridge is an independent open-source project. It is not affiliated with, endorsed by or
> supported by Adobe. Adobe, Adobe Commerce and Live Search are trademarks of Adobe Inc. See [NOTICE](NOTICE).

- **Read-only by default.** Out of the box it uses the storefront APIs only (Catalog Service and Live Search GraphQL)
  with the store's public API key and cannot change anything. Synonyms and merchandising rules can be changed only
  after you turn on [writes](docs/guide/writes.md), and a person approves every change.
- **Commerce Optimizer.** A scope can also be a public Commerce Optimizer catalog view (`LB_API=optimizer`); search,
  facets, products, variants and attributes work there, the customer-group and category-tree tools do not. See the
  [configuration guide](docs/guide/configuration.md#commerce-optimizer-catalog-views).
- **Scope-aware.** Every answer is for one data space, website, store, store view and customer group, and says so.
  Several scopes (for example guest and B2B) can be configured and compared side by side.
- **Safe with untrusted text.** Product names and descriptions come back inside marked `<untrusted-data>` blocks;
  the key is never echoed or logged; requests are budgeted and bounded.

## Quick start (Claude Code, Cursor, VS Code, Claude Desktop)

You need the store's **environment id** (the Live Search data space id) and its **storefront API key**: the same
values the storefront sends as `Magento-Environment-Id` and `X-Api-Key`.

Install the program once (Node 24 or newer). Do not start it with `npx`: a client starts the server in the open project, and
npx runs programs that the open project folder brings along, which could get your keys.

```sh
npm install -g livesearch-bridge
livesearch-bridge config snippet claude-code   # or: claude-desktop, cursor, vscode
```

prints a configuration block with placeholders. For Claude Code:

```sh
claude mcp add livesearch \
  -e LB_ENVIRONMENT_ID=<your-environment-id> \
  -e LB_API_KEY=<your-api-key> \
  -e LB_STORE_VIEW_CODE=default \
  -- livesearch-bridge
```

Then ask: *"Which store am I connected to?"*, *"What does a guest see for 'rain jacket'?"*, *"Why doesn't SKU
ABC-123 show up in the tents category?"*

Check a configuration without an MCP client: `LB_ENVIRONMENT_ID=… LB_API_KEY=… livesearch-bridge doctor`.

The Claude Code plugin in [`plugins/livesearch-bridge`](plugins/livesearch-bridge) adds the server, commands
(`/ls-search`, `/ls-diagnose`, `/ls-status`, `/ls-audit`, `/ls-facet`, `/ls-merch`) and skills; it asks for the settings once and keeps the key in the system keychain.

Install it with `claude plugin marketplace add mhidalgo-lab/livesearch-bridge` and
`claude plugin install livesearch-bridge@livesearch-bridge` ([plugin guide](docs/guide/claude-code-plugin.md)).

### Documentation

On the web: <https://mhidalgo-lab.github.io/livesearch-bridge/>.

| For | Read |
|---|---|
| Your own machine | [Quick start](docs/guide/quickstart-local.md), [client setup](docs/guide/clients.md), [configuration](docs/guide/configuration.md), [troubleshooting](docs/guide/troubleshooting.md) |
| A team | [Self-hosting](docs/guide/self-hosting.md) (Docker, systemd, TLS proxy, backups, key rotation), [Cloudflare Workers](docs/guide/cloudflare.md), [managing the server](docs/guide/admin.md), [access model](docs/guide/access-model.md), [sign-in providers](docs/guide/identity-providers.md) |
| claude.ai and phones | [OAuth](docs/guide/oauth.md), [phones and claude.ai](docs/guide/oauth-phone.md) |
| Opt-in features | [Admin tools](docs/guide/admin-tools.md) (rules, synonyms, facets, analytics; read the risk first), [writes](docs/guide/writes.md), [monitors](docs/guide/monitors.md), [telemetry](docs/guide/telemetry.md), [tasks](docs/guide/tasks.md), [the result view](docs/guide/apps.md) |
| Upgrades and support | [Upgrading](docs/guide/upgrading.md), [versioning and support policy](docs/guide/versioning.md) |
| Security | [Security basics](docs/guide/security-basics.md), [verify a release](docs/guide/verify-release.md) |
| Reference | [Tools](docs/reference/tools.md), [CLI](docs/reference/cli.md), [prompts](docs/reference/prompts.md), [resources](docs/reference/resources.md), [admin API](docs/reference/admin-api.md), [client compatibility](docs/reference/client-compatibility.md) |

### Team server on Cloudflare Workers

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/mhidalgo-lab/livesearch-bridge/tree/main/apps/worker)

The same server runs as a Worker on D1. The tested way is the script: `npx wrangler login`, `pnpm build`, then
`pnpm cf:setup` (creates the database, generates and sets the secrets, deploys, creates the first owner, prints the
tokens once and connect snippet, and removes the bootstrap secret; safe to run again). The button provisions the D1
database and asks for the two secrets, but **does not create the first owner**: that still needs the script or one
`curl` (see the guide), and the bootstrap secret must be deleted afterwards. Moving a database from `serve` to a
Worker: `livesearch-bridge admin export` and `admin import`. Plans and limits (Free is for trying it out and a few
users; Paid for a team), costs, custom domain, scheduled jobs, key rotation, troubleshooting and teardown are in the
[Cloudflare guide](docs/guide/cloudflare.md).

## Tools

| Tool | What it answers |
|---|---|
| `whoami` | Which data space, store view and customer group am I searching as? Does the key work? |
| `search_products` | What does a shopper see for this phrase / category / filters, in ranked order, with prices? |
| `get_search_suggestions` | What does the search popover show while a shopper types: suggestions, related terms, first products? |
| `get_facets` | Which filters and bucket counts does the sidebar show? |
| `list_search_attributes` | Which attributes can be filtered and sorted on? |
| `list_categories` | Which categories can this customer group browse, and what is the path of *name*? |
| `get_product` | What does the search service hold for this SKU (attributes, images, options, price for the group; per group with `customer_groups`)? |
| `get_product_variants` | Which variants does a configurable product have; what does a selection resolve to? |
| `diagnose_product_visibility` | Why is this SKU missing for this phrase, category or customer group? Check by check. |
| `diagnose_facet` | Why is this facet or filter value missing or counted oddly? Check by check. |
| `scan_listing_quality` | What is wrong with this listing: no view data, price, image or URL, out of stock near the top, wrong context? Counts and example SKUs. |
| `check_search_queries` | Do these 20 search phrases return what they should: result counts, zero results, rank of expected SKUs, suggestions? |
| `compare_search_scopes` | How do results differ between customer groups (`customer_groups`) or store views (`compare`)? |

Opt-in **admin** group (`LB_GROUPS=…,admin`, needs the Commerce Services Connector key pair; see the
[admin tools guide](docs/guide/admin-tools.md) for the risk): `list_synonyms`, `list_merchandising_rules`,
`get_merchandising_rule`, `explain_query_rules` (why is this SKU pinned, buried or hidden for this phrase?),
`get_facet_config` and `get_search_performance`. It also lets the two diagnostic tools read rules and facet
configuration. All read-only.

On a team server with [search quality monitors](docs/guide/monitors.md) (scheduled query checks with regression alerts),
two more read tools are in the `search` group:

| Tool | Answers |
|---|---|
| `list_monitors` | Which saved query checks run on a schedule here, how did the last runs go and what is broken now? |
| `get_monitor_history` | When did a query start or stop failing, and with which counts and ranks? |

Opt-in **writes** group (four switches, off by default; see the [writes guide](docs/guide/writes.md)):
`create_synonym_group`, `update_synonym_group`, `delete_synonym_group`, `create_search_rule`, `update_search_rule`,
`set_search_rule_status`, `delete_search_rule`, `set_category_rule`, `delete_category_rule`, `list_changes` and
`undo_change`. A person approves every change.

Full arguments: [docs/reference/tools.md](docs/reference/tools.md).

Prompts (shown only when the tools they use are available): `investigate-missing-product`, `explain-search-results`,
`audit-search-quality`, `investigate-facet`, `compare-search-scopes`, `check-listing-quality`, and with the admin group
`explain-product-ranking`, `review-merchandising-rules`, `review-search-performance`, `audit-facet-config`. Prompt arguments for
scope, customer group, attribute and category path complete as you type, from configuration and from what earlier
calls cached (never an upstream request: a cold cache suggests nothing).

Resources: `livesearch://scopes` (configured scopes, no keys), `livesearch://scopes/{scope}/attributes` and
`livesearch://scopes/{scope}/categories` (one upstream request when not cached, first 1 000 rows), and the references
`livesearch://reference/filters`, `.../sort` and `.../visibility`.

## Status and roadmap

The local stdio server, the team server (Node, Docker or Cloudflare Workers), sign-in, OAuth, the opt-in admin tools and
the opt-in, human-approved writes are released. What comes next:
see [docs/ROADMAP.md](docs/ROADMAP.md). Feed ingestion is out of scope.

## Contributing and security

[CONTRIBUTING.md](CONTRIBUTING.md) (DCO sign-off), [AGENTS.md](AGENTS.md) (rules for humans and coding agents),
[SECURITY.md](SECURITY.md) (private vulnerability reporting), [docs/THREAT_MODEL.md](docs/THREAT_MODEL.md) and the
[security inventories](docs/security/README.md) (cryptography, logging, data protection).

## License

[Apache-2.0](LICENSE).
