# livesearch-bridge

An MCP server that lets AI assistants search, inspect and diagnose an Adobe Live Search storefront catalog:
search results and facets as shoppers see them, products per store view and customer group, and why a product does
not show up. Read-only.

> **Unofficial.** Not affiliated with, endorsed by or supported by Adobe. Adobe and Live Search are trademarks of
> Adobe Inc.

```sh
npm install -g livesearch-bridge

claude mcp add livesearch \
  -e LB_ENVIRONMENT_ID=<your-environment-id> \
  -e LB_API_KEY=<your-api-key> \
  -- livesearch-bridge
```

Do not start the server with `npx`: a client starts it in the open project, and npx runs programs that folder brings
along, which could get your keys.

`livesearch-bridge config snippet <claude-code|claude-desktop|cursor|vscode>` prints a configuration block;
`livesearch-bridge doctor` checks the settings, the MCP client config files it knows (read-only; it reports
whether keys are set, never their values) and the plugin version against the package version.

Documentation, tools and configuration: https://github.com/mhidalgo-lab/livesearch-bridge
