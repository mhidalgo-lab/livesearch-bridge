---
'livesearch-bridge': minor
---

OAuth hardening from the phase 6 security review (ADR-0019 amendments). A client registered at `/oauth/register` now
waits for an owner's approval (OAuth screen, or `POST /admin/v1/oauth/clients/approve?id=…`) before anyone can connect
it, and its consent page labels it "Unverified app". On `serve`, a client metadata host is resolved and refused unless
every address is public, and the document is fetched from a checked address only. `redirect_uri` is now required at
`/oauth/authorize` and `/oauth/token`. Unknown scopes are ignored (the grant is `mcp`). A token on a workspace its
person can no longer reach gets `403 insufficient_scope`. Within 10 seconds of a refresh, one replay of the old refresh
token gets a new pair instead of an error. Expired or revoked tokens no longer count against the failure throttle.
Registration is also limited to 30 an hour from everyone together, and unused registered clients are removed after 1
hour.
