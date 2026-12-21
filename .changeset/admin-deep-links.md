---
'livesearch-bridge': minor
---

Add optional admin deep links. Set `LB_ADMIN_URL` (or `adminUrl` per scope in the configuration file, or on a scope of the team server) to the https address of the Commerce admin, and the admin tools add links to the Live Search admin pages for synonyms, search rules, category rules and facets, and to a search rule by id, in their notes and structured content. Links are built from the configured URL and fixed paths only; an upstream id is encoded as one path segment. The page paths are best effort and not yet verified against a live admin. Without the setting nothing changes.
