# The result view (MCP Apps)

Clients that render [MCP Apps](https://github.com/modelcontextprotocol/ext-apps) can show a small chart next to the
answer of three tools:

| Tool | Shows |
|---|---|
| `get_facets` | The values of each facet with their counts, as horizontal bars. |
| `compare_search_scopes` | The position of each SKU in each scope. |
| `check_search_queries` | How many queries passed and failed, and why. |

There is nothing to set up, and nothing changes for a client without the capability. `LB_APPS=off` hides the view.

The view is one HTML page served by the bridge as `ui://livesearch-bridge/results.html`. It loads nothing from the
network, sends nothing but the handshake and its size to the client, and shows catalog text only as text. Every chart is
a table, so it can be read without color and reached with the keyboard. It follows the client's light or dark theme.

Over `serve` and the Worker it needs a client on the 2026-07-28 protocol.
