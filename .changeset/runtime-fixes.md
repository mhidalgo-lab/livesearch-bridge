---
"livesearch-bridge": patch
---

Audit rows and the daily usage total now count only the upstream requests that were actually admitted: an attempt
refused by the request ceiling, the credential rate limit or the quota is no longer counted. A client address that is
not an IP address is counted as `unknown` instead of by its text. `/readyz` reuses its result for 5 seconds. `admin
import` (and `--local`) now refuses a bundle that breaks the admin API's rules (token lifetime, live token count,
admin tokens, default scope, pass-through workspaces, optimizer scopes, grants outside their workspace). The key
re-seal reports coherent counts (`checked` equals the sum of the others), and a purge bounded to zero chunks deletes
nothing.
