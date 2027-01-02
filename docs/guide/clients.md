# Client setup

How to add livesearch-bridge to an MCP client: as a local program on your machine, or as a connection to a team server.
Which clients have been checked, and how, is in [client compatibility](../reference/client-compatibility.md).

## On your machine

Install the program once (Node 24 or newer):

```sh
npm install -g livesearch-bridge
```

The client starts that installed program. Do not use `npx` as the command: the client starts the server in the open project,
and npx runs programs that the open project folder brings along, which could get your keys. `livesearch-bridge doctor` warns
about such entries; change yours to the blocks below. Update with `npm install -g livesearch-bridge@X.Y.Z`.

Replace the placeholders with your environment id and storefront
key ([where to find them](quickstart-local.md#1-collect-two-values)). The same blocks come from
`livesearch-bridge config snippet <client>`.

Claude Code users can install the [plugin](claude-code-plugin.md) instead: it adds commands and keeps the key in the system
keychain.

<!-- generated:local (pnpm docs:reference) -->

### Claude Code

Run in a terminal.

```sh
claude mcp add livesearch \
  -e LB_ENVIRONMENT_ID='<your-environment-id>' \
  -e LB_API_KEY='<your-api-key>' \
  -e LB_STORE_CODE='main_website_store' \
  -e LB_STORE_VIEW_CODE='default' \
  -- livesearch-bridge
```

### Claude Desktop

`claude_desktop_config.json` (Settings, Developer, Edit Config). Restart Claude Desktop afterwards.

```json
{
  "mcpServers": {
    "livesearch": {
      "command": "livesearch-bridge",
      "args": [],
      "env": {
        "LB_ENVIRONMENT_ID": "<your-environment-id>",
        "LB_API_KEY": "<your-api-key>",
        "LB_STORE_CODE": "main_website_store",
        "LB_STORE_VIEW_CODE": "default"
      }
    }
  }
}
```

### Cursor

`.cursor/mcp.json` in the project, or `~/.cursor/mcp.json` for every project.

```json
{
  "mcpServers": {
    "livesearch": {
      "command": "livesearch-bridge",
      "args": [],
      "env": {
        "LB_ENVIRONMENT_ID": "<your-environment-id>",
        "LB_API_KEY": "<your-api-key>",
        "LB_STORE_CODE": "main_website_store",
        "LB_STORE_VIEW_CODE": "default"
      }
    }
  }
}
```

### VS Code

`.vscode/mcp.json` in the workspace. VS Code asks for the key and keeps it out of the file.

```json
{
  "inputs": [
    {
      "type": "promptString",
      "id": "lb-api-key",
      "description": "Live Search API key",
      "password": true
    }
  ],
  "servers": {
    "livesearch": {
      "type": "stdio",
      "command": "livesearch-bridge",
      "args": [],
      "env": {
        "LB_ENVIRONMENT_ID": "<your-environment-id>",
        "LB_API_KEY": "${input:lb-api-key}",
        "LB_STORE_CODE": "main_website_store",
        "LB_STORE_VIEW_CODE": "default"
      }
    }
  }
}
```

<!-- /generated:local -->

### Any other client

Use the Claude Desktop block. Most clients take the same `command`, `args` and `env`, sometimes under another name.

To keep the key out of the file, put it in the [OS keychain](configuration.md#os-keychain). For several stores or customer
groups, point `LB_CONFIG` at a [YAML file](configuration.md#yaml-several-scopes).

## A team server

The address is the workspace's: `https://bridge.example.com/mcp/<workspace>`. A client signs in to it in one of two ways:

| | Device token | OAuth |
|---|---|---|
| For | Clients that can send a header | Clients that open a browser to sign in, such as claude.ai |
| You need | A token of scope `mcp` | `LB_OAUTH=on` on the server |
| Setup | The blocks below | Give the client the address only; see [OAuth](oauth.md) and [phones and claude.ai](oauth-phone.md) |

The panel's **Connect** page shows these blocks with your own address, and can create a token and fill it in once.

<!-- generated:remote (pnpm docs:reference) -->

### Claude Code with a device token

Run in a terminal. Add `--scope user` to use it in every project, or `--scope project` to share the entry through .mcp.json (do not commit a real token).

```sh
claude mcp add --transport http \
  livesearch-team \
  https://bridge.example.com/mcp/team \
  --header "Authorization: Bearer YOUR_DEVICE_TOKEN"
```

### Claude Desktop with a device token

claude_desktop_config.json (Settings, Developer, Edit Config). Restart Claude Desktop afterwards.

```json
{
  "mcpServers": {
    "livesearch-team": {
      "command": "npx",
      "args": [
        "mcp-remote",
        "https://bridge.example.com/mcp/team",
        "--header",
        "Authorization:${LB_HEADER_1}"
      ],
      "env": {
        "LB_HEADER_1": "Bearer YOUR_DEVICE_TOKEN"
      }
    }
  }
}
```

- The config file of Claude Desktop starts local programs; it does not take a remote URL with headers. This entry runs the mcp-remote proxy (it needs Node.js) so the token is sent as a header.
- Connectors added in Claude Desktop under Settings, Connectors use OAuth, which this server does not offer for device tokens, so they cannot carry the token.

### VS Code with a device token

.vscode/mcp.json in the workspace, or "MCP: Open User Configuration" for every workspace.

```json
{
  "inputs": [
    {
      "type": "promptString",
      "id": "livesearch-token",
      "description": "LiveSearch Bridge device token",
      "password": true
    }
  ],
  "servers": {
    "livesearch-team": {
      "type": "http",
      "url": "https://bridge.example.com/mcp/team",
      "headers": {
        "Authorization": "Bearer ${input:livesearch-token}"
      }
    }
  }
}
```

- VS Code asks for the token the first time the server starts and keeps it out of the file, so the file is safe to commit. Paste the device token when it asks.

### Cursor with a device token

.cursor/mcp.json in the project, or ~/.cursor/mcp.json for every project.

```json
{
  "mcpServers": {
    "livesearch-team": {
      "url": "https://bridge.example.com/mcp/team",
      "headers": {
        "Authorization": "Bearer YOUR_DEVICE_TOKEN"
      }
    }
  }
}
```

- The file holds the token: keep it out of version control.

### Windsurf with a device token

Windsurf: Cascade, MCP servers, View raw config. Check the client's documentation for the file location.

```json
{
  "mcpServers": {
    "livesearch-team": {
      "serverUrl": "https://bridge.example.com/mcp/team",
      "headers": {
        "Authorization": "Bearer YOUR_DEVICE_TOKEN"
      }
    }
  }
}
```

- Windsurf names the URL field serverUrl in this file. Its documentation moves, so check the current field names there if the server does not connect.
- The file holds the token: keep it out of version control.

### Other clients with a device token

Any client that connects to a remote MCP server over Streamable HTTP.

```json
{
  "url": "https://bridge.example.com/mcp/team",
  "headers": {
    "Authorization": "Bearer YOUR_DEVICE_TOKEN"
  }
}
```

- Send POST requests with these headers to the URL. Field names differ between clients.

<!-- /generated:remote -->

A [pass-through workspace](access-model.md#pass-through-workspaces) also needs your storefront key and environment id as
headers; its *Connect* page adds them.

## Check it

Ask *"Which store am I connected to?"*. The assistant calls `whoami` and names the data space, store view and customer
group. From a terminal:

- Local: `livesearch-bridge doctor`, with the same variables.
- Team server: [`doctor --remote`](admin.md#checking-a-workspace-with-an-mcp-token).

A client reads the tool list when it connects. After you upgrade or change groups, restart the client or reconnect the
server.

If nothing works, see [troubleshooting](troubleshooting.md).
