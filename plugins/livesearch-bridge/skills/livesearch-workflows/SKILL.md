---
name: livesearch-workflows
description: How to answer questions about an Adobe Live Search storefront catalog (search results, facets, product visibility, prices per customer group) with the livesearch-bridge MCP tools. Use when the user asks why a product is missing, what shoppers see for a search, which filters exist, or how results differ between stores or customer groups.
---

# Answering Live Search questions

## Which tool

| Question | Tool |
|---|---|
| "Is this connected? Which store am I looking at?" | `whoami` |
| "What do shoppers see for *phrase* / in *category*?" | `search_products` (add `include_facets`) |
| "What does the search box suggest while typing *ten*?" | `get_search_suggestions` |
| "Which filters does the sidebar show?" | `get_facets` |
| "Can I filter or sort by *attribute*?" | `list_search_attributes` |
| "Which categories are there?", "What is the path of *category*?" | `list_categories` (any `category_path` also takes a category name) |
| "Show me SKU X" | `get_product` |
| "What sizes/colours does X come in?" | `get_product` then `get_product_variants` |
| "Which options are left after picking size M, and is that child in stock?" | `get_product_variants` with `option_ids` and `refine: true` |
| "Why doesn't X show up?" | `diagnose_product_visibility` |
| "What is wrong with this category or search page?" (missing images, prices, stock, view data) | `scan_listing_quality` (up to 5 pages; says unknown for what the API does not return) |
| "Do these search phrases still return the right products?" (up to 20, with expected SKUs and ranks) | `check_search_queries` |
| "Why does a wholesale buyer see different results?" | `compare_search_scopes` |
| "Do these queries return what we expect?" | `check_search_queries` (if the server has it; `/ls-audit`) |
| "Why is this facet or filter value missing or wrong?" | `diagnose_facet` (if the server has it; `/ls-facet`) |

## Debugging ladders

**Product not showing up**
1. `diagnose_product_visibility` with the SKU, plus the phrase or category path where it should appear and the
   customer group.
2. Not indexed at all → misspelled SKU (matching is exact), disabled product, not in this website, catalog not synced
   yet, wrong store or store view code, or hidden for the customer group (the tool checks guests too).
3. Indexed but not in search → visibility lacks *Search*, the phrase does not match searchable attributes (suggest a
   synonym), or it ranks below the first 100 (relevance or a merchandising rule).
4. Indexed but not on the category page → visibility lacks *Catalog* or the category path is wrong.

**Wrong price for a customer group**
1. `get_product` with `customer_group` set to the group id; compare with group `0` (guests).
2. Missing price for a group usually means the price data for that group has not been exported, or the product is
   hidden for it.

**Filter not working**
1. `list_search_attributes`: is the attribute filterable in search for this scope?
2. If not, it must be marked filterable in search in the commerce admin and its metadata re-synced.
3. Facets only appear for attributes configured as facets in the Live Search admin.

## Habits
- Start with `whoami` when results look empty or wrong: a wrong store view code or environment type explains a lot.
- Report the scope and customer group with every finding.
- Keep requests small: use `limit`, and page with `cursor` only when asked.

## Several servers

More than one livesearch-bridge server can be connected at once (for example one per store, or the plugin plus a
server added by hand). Their tools then appear under different server names, such as `livesearch` and
`livesearch-staging`.

1. Never mix servers within one answer. Pick one and say which.
2. Choose by what the user said: a server name or a store, environment or customer group they mentioned. If you
   cannot tell from the names, call `whoami` on each and match the data space, store view and environment it shows.
3. If it is still ambiguous (two servers fit, or none obviously does), ask the user which one to use before
   searching. Do not guess, and do not run the same question on every server unless they ask for a comparison.
4. A server that only offers `whoami` and reports `LB_CONFIG_MISSING` is not configured: do not choose it. Tell the
   user which settings it lists as missing.

Optional tools (`check_search_queries`, `diagnose_facet`) exist only in newer server versions: check the tool list, and say
that the server version does not have the tool instead of failing.
