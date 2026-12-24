# CLI reference

`livesearch-bridge` is one program: the local stdio server, the team server and the commands that manage it. Run it with
`npx -y livesearch-bridge ...`, or install it with `npm install -g livesearch-bridge`. It needs Node 24 or newer.

## Commands

<!-- generated:cli (pnpm docs:reference) -->

```text
livesearch-bridge — unofficial MCP server for Adobe Live Search (not affiliated with Adobe)

Usage:
  livesearch-bridge [stdio]              Serve MCP over stdio (default)
  livesearch-bridge serve                Run the team server over HTTP (LB_MASTER_KEY, LB_DB_PATH, LB_SERVE_HOST, LB_SERVE_PORT; see docs/guide/configuration.md)
  livesearch-bridge doctor               Check client config files, the plugin version and the connection (read-only)
  livesearch-bridge doctor --remote <url>
                                         Check a team server workspace with the token in LB_REMOTE_TOKEN
  livesearch-bridge config snippet <client>
                                         Print a client configuration (claude-code, claude-desktop, cursor, vscode)
  livesearch-bridge healthcheck          Exit 0 if a local serve answers /healthz (the container HEALTHCHECK; reads LB_SERVE_PORT only)
  livesearch-bridge admin <resource> <verb>
                                         Manage the team server: users, tokens, credentials, scopes, workspaces, grants, audit (admin --help)
  livesearch-bridge rotate-keys          Re-seal stored keys under the first master key (local database)
  livesearch-bridge version              Print the version
  livesearch-bridge help                 This text

Configuration comes from LB_* environment variables or an LB_CONFIG YAML file;
see https://github.com/mhidalgo-lab/livesearch-bridge/blob/main/docs/guide/configuration.md
```

<!-- /generated:cli -->

| Command | Guide |
|---|---|
| `stdio` | [Quick start](../guide/quickstart-local.md), [configuration](../guide/configuration.md) |
| `serve` | [Self-hosting](../guide/self-hosting.md), [settings](../guide/configuration.md#team-server-livesearch-bridge-serve) |
| `doctor` | [Quick start](../guide/quickstart-local.md#2-check-them) |
| `doctor --remote` | [Checking a workspace](../guide/admin.md#checking-a-workspace-with-an-mcp-token) |
| `config snippet` | [Client setup](../guide/clients.md) |
| `healthcheck` | [Docker](../guide/docker.md#health) |
| `rotate-keys` | [Key rotation](../guide/self-hosting.md#key-rotation) |

## Admin commands

<!-- generated:admin (pnpm docs:reference) -->

```text
livesearch-bridge admin: manage the team server

Usage:
  livesearch-bridge admin init [--name <your name>] [--email <e>] [--workspace <name>]   (local database only)
  livesearch-bridge admin users list
  livesearch-bridge admin users create --name <name> [--email <e>] [--role member|admin|owner]
  livesearch-bridge admin users update <id|email> [--name <n>] [--email <e|none>] [--role <r>] [--disable|--enable]
  livesearch-bridge admin users disable <id|email>
  livesearch-bridge admin users delete <id|email>
  livesearch-bridge admin tokens list <user|me>
  livesearch-bridge admin tokens create <user|me> --name <name> [--days 1-365] [--scope mcp|admin]   (admin: owners and admins only)
  livesearch-bridge admin tokens revoke <token-id|prefix> [--user <user|me>]
  livesearch-bridge admin setup-code [--user <id|email>] [--minutes N]
  livesearch-bridge admin tokens revoke-all <user|me>
  livesearch-bridge admin credentials list
  livesearch-bridge admin credentials create --name <name> [--key-stdin] [--scope <name> | --file scope.json]
  livesearch-bridge admin credentials set-key <name|id> [--key-stdin] [--scope <name> | --file scope.json]
  livesearch-bridge admin credentials test <name|id> [--scope <name> | --file scope.json]
  livesearch-bridge admin credentials delete <name|id>
  livesearch-bridge admin scopes list
  livesearch-bridge admin scopes create --name <name> [--file scope.json] [--api catalog-service|search|optimizer] [--environment ...] [--environment-id ...] ... [--credential <name|id>]
  livesearch-bridge admin scopes update <name|id> [scope flags | --file scope.json] [--credential <name|id> | --no-credential] [--admin-writes on|off]
  livesearch-bridge admin scopes delete <name|id>
  livesearch-bridge admin workspaces list
  livesearch-bridge admin workspaces create --name <name> [--mode stored|pass-through] [--groups a,b] [--tools a,b] [--call-budget N] [--daily-quota N] [--default-scope S] [--scopes a,b]
  livesearch-bridge admin workspaces update <name|id> [--mode m] [--groups a,b] [--tools a,b|all] [--call-budget N] [--daily-quota N|none] [--default-scope S|none] [--disable|--enable] [--write-policy off|requester|requester-prompt|second-person]
  livesearch-bridge admin workspaces set-scopes <name|id> --scopes a,b
  livesearch-bridge admin workspaces delete <name|id>
  livesearch-bridge admin grants list [--workspace <name|id>] [--user <id|email>]
  livesearch-bridge admin grants create --workspace <name|id> --user <id|email> [--scopes a,b] [--groups a,b] [--tools a,b] [--call-budget N] [--daily-quota N|none]
  livesearch-bridge admin grants update <id> [--scopes a,b] [--groups a,b] [--tools a,b] [--call-budget N] [--daily-quota N|none] [--reset scopes,groups,tools,call-budget,daily-quota]
  livesearch-bridge admin grants delete <id>
  livesearch-bridge admin usage users [--workspace <name|id>] [--from YYYY-MM-DD] [--to YYYY-MM-DD]
  livesearch-bridge admin usage me
  livesearch-bridge admin scopes export --out <file> [--format json|yaml] [--scopes a,b] [--with-keys] [--with-admin-keys] [--passphrase-file <f> | --passphrase-env <NAME>]
  livesearch-bridge admin scopes import --in <bundle, document or YAML file> [--replace] [--with-admin-keys] [--passphrase-file <f> | --passphrase-env <NAME>]
  livesearch-bridge admin monitors list [--workspace <name|id>]
  livesearch-bridge admin monitors get <id>
  livesearch-bridge admin monitors create --workspace <name|id> --scope <name> --name <n> --every 1h|6h|12h|24h|7d --file monitor.json [--count-change <percent>] [--webhook-url-stdin] [--disable]
  livesearch-bridge admin monitors update <id> [--file monitor.json] [--name ...] [--scope ...] [--every ...] [--count-change <percent>] [--webhook-url-stdin | --no-webhook] [--enable|--disable] [--reset-baseline]
  livesearch-bridge admin monitors delete <id>
  livesearch-bridge admin monitors history <id> [--limit N]
  livesearch-bridge admin monitors rotate-secret <id>
  livesearch-bridge admin audit list [--user u] [--workspace w] [--action tool|admin|auth] [--since <date|ms>] [--until <date|ms>] [--limit N] [--before-id N]
  livesearch-bridge admin audit purge --older-than-days <N>   (local database only)
  livesearch-bridge admin export --out <bundle file> [--key-file <file for the transfer key>]   (local database only)
  livesearch-bridge admin import --bundle <file> --key-file <file> (--url <worker url> | --local)
  livesearch-bridge rotate-keys [--batch-size N]   (local database only)

Global flags:
  --json            Print the API's JSON (for scripts)
  --as <id|email>   Local target: the owner or admin who acts (default: the only owner)
  --server <url>    Remote target: a team server, with an ADMIN-scope device token in LB_ADMIN_TOKEN
                    ('admin init' prints one; a token of scope mcp is refused by the admin API)

Target: by default the database in LB_DB_PATH, opened with the master key from LB_MASTER_KEY_FILE (or LB_MASTER_KEY).
Secrets are never taken from arguments: a storefront key comes from a hidden prompt or from stdin with --key-stdin.
```

<!-- /generated:admin -->

Examples of each are in [managing the team server](../guide/admin.md); moving a database to a Worker is in the
[Cloudflare guide](../guide/cloudflare.md#moving-a-serve-database-to-a-worker). Every command calls the
[admin API](admin-api.md).

## Secrets

No command takes a secret as an argument, because arguments show in the process list and the shell history. A flag such as
`--key` or `--token` is refused.

| Secret | Where it comes from |
|---|---|
| Storefront key, admin key pair | The environment ([configuration](../guide/configuration.md)) or the [OS keychain](../guide/configuration.md#os-keychain); for `admin credentials`, a hidden prompt or `--key-stdin` |
| Master key | `LB_MASTER_KEY_FILE` or `LB_MASTER_KEY` |
| Admin token, for `admin --server` | `LB_ADMIN_TOKEN` |
| Workspace token, for `doctor --remote` | `LB_REMOTE_TOKEN` |

## Exit codes

| Code | Meaning |
|---|---|
| 0 | Done |
| 1 | Refused or failed, including a wrong configuration. The message names the reason, often an `LB_*` code |
| 2 | The command line is wrong |

`healthcheck` answers 0 when the server is healthy and 1 otherwise. `doctor --remote` tells failures apart:

| Exit | Meaning |
|---|---|
| 0 | OK |
| 1 | The server refused or failed (403, 429, 5xx), or its connection to Live Search does not work |
| 2 | Usage: no URL, no token, or a URL that is not allowed |
| 3 | Unreachable (DNS, connection, TLS, timeout) |
| 4 | Not a livesearch-bridge at this URL (or a redirect) |
| 5 | 401: the token is wrong, expired, revoked or an admin token |
| 6 | 404: no workspace of that name for this token, or a wrong path |

## Output

Results go to stdout and messages to stderr. While the stdio server runs, stdout carries the MCP protocol only. `--json`
makes an `admin` command print the API's JSON; the text output is for people and can change.
