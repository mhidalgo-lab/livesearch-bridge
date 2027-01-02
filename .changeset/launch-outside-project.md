---
'livesearch-bridge': minor
---

Security: an open project folder could run its own program with your keys. MCP clients start the server in that folder, and
`npx` runs what the folder brings along (`node_modules/.bin`, `.npmrc`). The Claude Code plugin and the Agent Plugins
`mcp.json` now start it from the plugin's folder, and `config snippet` prints entries that start the installed program (a team
server in Claude Desktop still uses `npx` for `mcp-remote`).

**Change the entries you added by hand:** run `npm install -g livesearch-bridge`, then use `livesearch-bridge` as the command,
without `npx` and its arguments, or print the entry again with `livesearch-bridge config snippet <client>`.
`livesearch-bridge doctor` now warns about entries that need it. Plugin users update the plugin; if you set the admin private
key file as a relative path, make it absolute.
