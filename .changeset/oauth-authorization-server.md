---
'livesearch-bridge': minor
---

OAuth 2.1 for MCP clients (ADR-0019), off unless `LB_OAUTH=on`. With it on, `serve` and the Worker add the discovery
documents (`/.well-known/oauth-authorization-server`, `/.well-known/oauth-protected-resource/mcp/{workspace}`) and
`/oauth/authorize`, `/oauth/token` and `/oauth/revoke`. An MCP client that receives a 401 from `/mcp/{workspace}` can then
sign its user in through the panel, show a consent page and get a token bound to that one workspace, with PKCE (S256)
and refresh token rotation. Clients identify themselves with a metadata document URL from a host in
`LB_OAUTH_CLIENT_METADATA_HOSTS`, or register at `/oauth/register` while an owner has opened registration. Access tokens
last 1 hour; refresh tokens 30 days unused and 90 days at most; each user can have 10 connected apps. Device tokens keep
working unchanged. On the Worker, OAuth needs the `RATE_LIMIT_OAUTH` and `RATE_LIMIT_OAUTH_REGISTER` Rate Limiting
bindings (see `wrangler.jsonc`).
