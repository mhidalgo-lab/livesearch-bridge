---
'livesearch-bridge': minor
---

Four new prompts (`audit-search-quality`, `investigate-facet`, `compare-search-scopes`, `check-listing-quality`), each
offered only when the tools it uses are available. Prompt and resource arguments now complete: scope names and
customer groups from configuration, attribute codes and category paths from the cached metadata and category tree
(no upstream request; a cold cache suggests nothing). New resources: `livesearch://scopes` (no keys),
`livesearch://scopes/{scope}/attributes` and `livesearch://scopes/{scope}/categories` (first 1 000 rows, upstream text
inside the untrusted-data envelope) and the references `livesearch://reference/sort` and `.../visibility`.
