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
| "Show me SKU X" | `get_product` |
| "What sizes/colours does X come in?" | `get_product` then `get_product_variants` |
| "Which options are left after picking size M, and is that child in stock?" | `get_product_variants` with `option_ids` and `refine: true` |
| "Why doesn't X show up?" | `diagnose_product_visibility` |
| "Why does a wholesale buyer see different results?" | `compare_search_scopes` |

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
