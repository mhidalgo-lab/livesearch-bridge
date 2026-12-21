---
'livesearch-bridge': minor
---

Add four MCP prompts for merchandising questions (`explain-product-ranking`, `review-merchandising-rules`, `review-search-performance`, `audit-facet-config`), offered only to callers who hold the admin tools they use, so the prompt list of everyone else is unchanged. The Claude Code plugin gains settings for tool groups and the admin key pair (all empty by default, which leaves the admin group off), a `/ls-merch` command and skill guidance for the admin tools. New guide: `docs/guide/admin-tools.md` (the risk of the key pair, setup on stdio and the team server, the gateway, troubleshooting the opaque 403, rotating a leaked key).
