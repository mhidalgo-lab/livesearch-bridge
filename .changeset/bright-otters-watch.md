---
'livesearch-bridge': minor
---

Search quality monitors on the team server (`serve` and the Worker): a saved `check_search_queries` input runs on a
schedule in one workspace scope, reports when a query starts or stops failing, and can call a signed webhook on a host
listed in `LB_WEBHOOK_HOSTS`. Managed with `admin monitors`, the panel or `/admin/v1/monitors`; read with the new
`list_monitors` and `get_monitor_history` tools. The Worker configuration gains a second cron trigger (every 5 minutes), and one HTTP request on the Free
plan may make 28 upstream requests in total (30 before).
