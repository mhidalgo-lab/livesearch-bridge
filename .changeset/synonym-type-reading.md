---
'livesearch-bridge': patch
---

`list_synonyms` and `explain_query_rules` read a synonym group's kind from its type. An equivalent group that also has an anchor was reported as `one_way`, and `explain_query_rules` missed it when the phrase was one of its terms.
