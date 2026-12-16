---
'livesearch-bridge': minor
---

The panel gets "My access" and "Connect" for every role. My access shows a person's workspaces and what they are offered,
their device tokens (create an `mcp` token, shown once, and revoke), their sessions and their personal scopes. Connect
gives the MCP address of a workspace and the configuration for Claude Code, Claude Desktop, VS Code, Cursor, Windsurf
and other clients, with an optional token created for the snippet and shown once. Members can bring personal scopes with
their own storefront key into a workspace that allows it (new workspace setting `memberScopes`, off by default, stored
workspaces only): sealed, usable only by their owner, never readable by administrators, and covered by key rotation and
by export and import. New admin API routes: `/me/grants`, `/me/tokens`, `/me/scopes`, `/users/{id}/member-scopes` and
`/member-scopes/{id}`. The database migrates to schema version 7.
