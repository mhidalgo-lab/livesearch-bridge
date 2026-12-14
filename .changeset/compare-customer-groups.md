---
'livesearch-bridge': minor
---

`compare_search_scopes` takes `customer_groups` (two or three group ids or hashes) to compare customer groups of one
scope, as an alternative to `compare`. `get_product` takes `customer_groups` too and returns price and availability
per group, one row per group (its declared cost is now 3; one group still costs 1). New setting
`LB_CUSTOMER_GROUP_NAMES` (`0=Guest,2=Wholesale`; `customerGroupNames` in the YAML file, per scope or in `defaults`)
gives groups readable names in output and in `whoami`; a group is shown by name or id, never only as a hash.
