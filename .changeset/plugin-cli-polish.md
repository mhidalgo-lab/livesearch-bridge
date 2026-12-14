---
'livesearch-bridge': minor
---

Setup mode now also applies when the API key is missing or empty (for example an unfilled plugin setting), and the
`whoami` setup message names what is missing. `doctor` reports which known MCP client config files (Claude Code,
Claude Desktop, Cursor, VS Code) have a livesearch-bridge entry, whether its command looks right and whether the
environment id and key are set (never their values), and compares pinned and plugin versions with the package
version. The Claude Code plugin gains `/ls-status`, `/ls-audit` and `/ls-facet`, and its skills choose one server
when several are connected.
