---
'livesearch-bridge': minor
---

Hardening of the panel API after an audit. Checks of a personal scope (create, change of configuration or key, test)
now claim their slot atomically, so parallel requests make one upstream request, and are charged to the scope's and the
user's rate-limit buckets (429 `LB_ADMIN_RATE_LIMITED`); a change that alters nothing no longer probes. Creating a user
with an email, changing any email, and creating or changing a grant need a sign-in from the last 10 minutes. The caps of
10 personal scopes and 20 live tokens hold under parallel requests. `GET /me/grants` and the unpaged workspace list use a
fixed number of queries, the audit log returns a cursor only when another page exists, and users page by creation time
then id.
