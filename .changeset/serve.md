---
"livesearch-bridge": minor
---

Add `livesearch-bridge serve`, the team server: Streamable HTTP MCP at `POST /mcp/{workspace}` (stateless, both protocol eras) behind device tokens, with per-workspace tools and budgets, per-token, per-user and per-credential rate limits, a daily upstream quota, an audit log (argument names only), pass-through workspaces (`LB-Api-Key` and scope headers), `/healthz` and `/readyz`. Configured with `LB_MASTER_KEY`, `LB_DB_PATH`, `LB_SERVE_*`, `LB_RATE_LIMIT_PER_MINUTE` and related variables (docs/guide/configuration.md). In a workspace, `whoami` also reports the workspace, effective call budget, daily quota and today's use.
