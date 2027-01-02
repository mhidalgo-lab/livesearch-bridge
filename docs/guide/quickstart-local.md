# Quick start: local (stdio)

livesearch-bridge runs on your machine, started by your MCP client. It reads your store's catalog through the same
storefront APIs the shop uses. It is read-only and unofficial (not affiliated with Adobe).

## 1. Collect two values

| Value | Where to find it | Setting |
|---|---|---|
| Environment id (data space id) | Commerce admin: *Stores › Configuration › Services › Commerce Services Connector* (SaaS data space), or the `Magento-Environment-Id` header your storefront sends | `LB_ENVIRONMENT_ID` |
| Storefront API key | Commerce Services Connector (production or sandbox key), or the `X-Api-Key` header your storefront sends | `LB_API_KEY` |

If your store does not use the default website (`base`), store group (`main_website_store`) or store view
(`default`), note those codes too: `LB_WEBSITE_CODE`, `LB_STORE_CODE` (the **store group** code), `LB_STORE_VIEW_CODE`.
For a sandbox data space, set `LB_ENVIRONMENT=sandbox`.

## 2. Check them

Install the program (Node 24 or newer) and run its check:

```sh
npm install -g livesearch-bridge
LB_ENVIRONMENT_ID=<id> LB_API_KEY=<key> livesearch-bridge doctor
```

`doctor` first lists the MCP client configuration files it knows (Claude Code `.mcp.json` and `~/.claude.json`,
Claude Desktop, Cursor, VS Code), says whether each has a livesearch-bridge entry, whether its command looks right
and whether `LB_ENVIRONMENT_ID` and `LB_API_KEY` are set (only "set" or "not set", never a value), and compares a
pinned `livesearch-bridge@x.y.z` and any installed Claude Code plugin with the running version. Then it prints the
scope it would use (never the key) and runs one minimal search. Warnings do not change the exit code; a failed
connection check does.

## 3. Add it to your client

```sh
livesearch-bridge config snippet claude-code      # claude-desktop | cursor | vscode
```

prints a block with placeholders; put your values in. Claude Code users can install the plugin instead: it asks
for the values once and stores the key in the system keychain.

## 4. Ask

- "Which store view and customer group am I connected as?"
- "What does a guest see when searching for *rain jacket*? Include facets."
- "Why doesn't SKU *ABC-123* show up in *women/jackets*?"
- "Compare *camping* results for guests and customer group 2."

Next: [configuration](configuration.md) for several stores or customer groups, [troubleshooting](troubleshooting.md).
