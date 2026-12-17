---
'livesearch-bridge': minor
---

Admin panel and API for OAuth (ADR-0019): "Connected apps" lets everyone see and disconnect the apps they connected; the
"OAuth" screen and `/admin/v1/connections`, `/admin/v1/oauth/clients` and `/admin/v1/oauth/settings` let owners and admins
list and disconnect apps, delete clients and (owners) open or close dynamic client registration. The audit log takes a
`namePrefix` filter (`oauth.` for every OAuth action).
