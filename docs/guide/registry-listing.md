# Registry listing

livesearch-bridge is listed in the [MCP Registry](https://registry.modelcontextprotocol.io) as
`io.github.mhidalgo-lab/livesearch-bridge`. The registry holds metadata only: the package itself comes from npm.

## Check the listing

```sh
curl -s 'https://registry.modelcontextprotocol.io/v0.1/servers/io.github.mhidalgo-lab%2Flivesearch-bridge/versions/latest'
```

Every release since 0.1.0 is there. `_meta` says which version is the latest and whether it is active. The registry is a
preview service without an uptime promise, so an empty answer does not mean the package is gone: npm is the source.

What makes the entry trustworthy:

- The `io.github.mhidalgo-lab/*` names can be published only from that GitHub organisation. The release workflow proves it with
  GitHub's OIDC token; no registry password or key exists.
- The npm package names the entry back (`mcpName` in its `package.json`), and the registry checks it when it publishes.
- An entry names one exact package version, and a version is listed only once npm serves it.

## What the entry contains

`server.json` in the repository: the name, the description, the npm package with `npx` as the way to run it, and the
settings a client can ask for. Only the two required settings are needed to start:

| Settings | For |
|---|---|
| `LB_ENVIRONMENT_ID`, `LB_API_KEY` | Required. The key is marked as a secret |
| `LB_ENVIRONMENT`, `LB_WEBSITE_CODE`, `LB_STORE_CODE`, `LB_STORE_VIEW_CODE`, `LB_CUSTOMER_GROUP`, `LB_STOREFRONT_URL` | Which store view and customer group to search, and links to it |
| `LB_GROUPS`, `LB_ADMIN_API_KEY`, `LB_ADMIN_PRIVATE_KEY_FILE`, `LB_ADMIN_GATEWAY` | The opt-in [admin tools](admin-tools.md) |
| `LB_WRITES`, `LB_ADMIN_WRITES` | The opt-in [writes](writes.md), which a person approves |

Everything else, including several scopes, keychain entries and Commerce Optimizer, is in the
[configuration guide](configuration.md). A client that lists servers from the registry can also start this one without
any setting and [see its tools](configuration.md#starting-without-credentials).

The entry describes the local (stdio) server only. A [team server](self-hosting.md) has its own address, so it cannot be
listed for everybody.

## Other directories

Several directories copy the registry or read GitHub and npm themselves. We submit nothing to them, they decide what they
show, and their copies can be old. State on 2026-12-24, read from their public pages:

| Directory | Listed | What it shows |
|---|---|---|
| [MCP Registry](https://registry.modelcontextprotocol.io) | yes | 0.1.0 to 0.9.0, latest 0.9.0 |
| [Glama](https://glama.ai/mcp/servers/mhidalgo-lab/livesearch-bridge) | yes | The current README; the page is not claimed and has no hosted release |
| [LobeHub](https://lobehub.com/mcp/mhidalgo-lab-livesearch-bridge) | yes | An unvalidated entry that says version "1.0.0", which is LobeHub's own number: no such release exists |
| [GitHub MCP Registry](https://github.com/mcp) | no | Not among its 1,455 servers |
| [mcp.so](https://mcp.so) | not found | |
| PulseMCP, Smithery | unknown | PulseMCP refuses automated reads; Smithery's API did not answer |

For the version to install, trust npm or the MCP Registry, and [verify what you run](docker.md#verify-before-you-run).

## For maintainers

`server.json` is written by `node scripts/release.ts sync-version`: the version comes from `apps/cli/package.json` and the
settings from `scripts/server-environment.ts`. Change that file, never `server.json`; `pnpm lint` fails when they differ,
and `apps/cli/test/server-json.test.ts` checks that every listed setting exists, is documented, and starts the server with
its default or empty. A published version cannot be edited: a correction appears with the next release
([releasing](../dev/releasing.md)).
