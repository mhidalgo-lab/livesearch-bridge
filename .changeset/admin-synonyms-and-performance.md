---
'livesearch-bridge': minor
---

Add `list_synonyms` and `get_search_performance` to the opt-in `admin` group (they need an admin credential on the scope). `list_synonyms` lists the synonym groups of a store view (`one_way` or `equivalent`), filterable by term and paged. `get_search_performance` reports search analytics for a date window (`to` excluded; default the last 30 full days): totals, most shown products, zero-result phrases and most frequent phrases, as the service gives them.
