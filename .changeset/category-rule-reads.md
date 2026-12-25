---
'livesearch-bridge': patch
---

Category merchandising rules, from testing real writes:

- `get_merchandising_rule` finds a category rule by its URL path. It takes one more request (at most 2).
- The approval preview of `set_category_rule` and `delete_category_rule` shows the products of the category page; it was
  empty on real stores. The approval names the category by its URL path.
- `list_merchandising_rules` with category rules works on stores with many thousands of categories.
- `list_categories` names its own argument, `parent_path`, when it resolved a category name.
