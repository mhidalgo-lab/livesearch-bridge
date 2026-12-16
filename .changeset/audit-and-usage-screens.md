---
'livesearch-bridge': minor
---

Audit and usage screens in the admin panel. **Audit** filters the log by user, workspace, tool or action name, kind,
outcome (ok, errors only, or one error code) and day range, with paging and a row detail that shows argument names
only. **Usage** shows calls and upstream requests per workspace and day against the daily quota, and per tool. New
admin API routes `GET /admin/v1/usage` and `GET /admin/v1/usage/tools` (at most 90 days), and `GET /admin/v1/audit`
accepts `name`, `outcome` and `errorsOnly`. A schema migration (version 6) adds the per-tool counters and the audit
indexes; it runs on start-up. Per-tool rows are purged with `LB_AUDIT_RETENTION_DAYS`.
