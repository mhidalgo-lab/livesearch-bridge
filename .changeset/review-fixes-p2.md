---
'livesearch-bridge': patch
---

Fixes from the phase 2 review and security audit: attribute-code suggestions now sit inside the untrusted-data
envelope instead of the hint; string values in `structuredContent` are cleaned like envelope text and `_meta` marks
them as untrusted; responses with warnings are not cached and the cache counts estimated heap size; `whoami` always
checks the connection upstream; `check_search_queries` runs every query that fits the budget and never stops the
call on one query's internal error; a category value with a slash is never matched loosely; `compare_search_scopes`
keeps columns apart when two groups share a name; `diagnose_facet` filters on the bucket's own spelling; storefront
links stay under the configured base path and escape characters that break Markdown links.
