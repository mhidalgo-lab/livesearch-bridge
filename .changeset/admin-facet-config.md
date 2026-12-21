---
'livesearch-bridge': minor
---

Add `get_facet_config` to the opt-in `admin` group: the facets configured in the Live Search admin, their order and type, compared with attribute metadata. `diagnose_product_visibility` and `diagnose_facet` now also read admin data (a hiding or burying merchandising rule, a missing facet configuration) when the caller holds the admin group and the scope has an admin credential; otherwise their output and requests are unchanged. Their declared costs rise to 10 and 8 requests (worst case, with admin).
