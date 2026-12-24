# Client compatibility

Which MCP clients have been checked against livesearch-bridge, and how. To set one up, see
[client setup](../guide/clients.md).

"Verified" means that a test in this repository exercises it. Everything else says so: a client can be expected to work and
still be unchecked.

## Local (stdio)

The built CLI is tested over stdio with the official MCP TypeScript SDK client, on Linux with Node 24 and 26. On macOS and
Windows the CLI's tests run with Node 24.

`livesearch-bridge config snippet` prints a block for Claude Code, Claude Desktop, Cursor and VS Code. The tests check the
blocks, not the clients that read them.

## Optional features

| Feature | Needs from the client | Without it |
|---|---|---|
| [Prompts](prompts.md) and [resources](resources.md) | Support for them | The tools work the same |
| [Approval of writes](../guide/writes.md#approval-on-stdio) on stdio | Elicitation | A preview only; the change cannot be applied. On a team server you approve on the panel |
| [Long calls as tasks](../guide/tasks.md) | The Tasks extension | The call answers when it is done |
| [Result view](../guide/apps.md) | MCP Apps | The answer as text |

## Team server: checked by the tests

Each row below is exercised by a test that runs in CI.

| Client | Auth | `serve` (Node) | Worker | Status |
|---|---|---|---|---|
| MCP TypeScript SDK client (`@modelcontextprotocol/client`) | OAuth, CIMD | verified | not tested | `packages/http-app/test/oauth-sdk-client.test.ts`: discovery from the workspace URL, consent, PKCE, the code exchange with `iss`, tool calls through the transport's auth provider, and a refresh |
| MCP TypeScript SDK client (`@modelcontextprotocol/client`) | OAuth, DCR | verified | not tested | Same file: dynamic registration while the switch is on, then the same flow |
| A spec-following client (raw HTTP) | OAuth, CIMD and DCR | verified | verified (DCR) | `packages/http-app/test/oauth*.test.ts`; `apps/worker/test/oauth.e2e.test.ts` (workerd and D1: metadata, registration, PKCE flow, an MCP call, rotation, revocation) |
| Any client with a static header | Device token (`Authorization: Bearer lbt_…`) | verified | verified | The device-token suites of phases 3 and 4 |

The "verified" cells cover the protocol as this server implements it. They do not show how a named third-party client
behaves.

## Team server: not checked yet

These named clients have not been verified against a reachable deployment. Each of these rows needs someone to connect the
real client to an `https:` deployment and record the result here.

| Client | Expected auth | `serve` (Node) | Worker | Status |
|---|---|---|---|---|
| claude.ai (web) | OAuth (CIMD or DCR, whichever the client uses) | not yet verified | not yet verified | needs a reachable deployment |
| Claude mobile apps | OAuth, through connectors added on claude.ai | not yet verified | not yet verified | needs a reachable deployment |
| Claude Desktop | OAuth, or a device token in a local configuration | not yet verified | not yet verified | needs a reachable deployment |
| Claude Code | OAuth, or a device token in an `Authorization` header | not yet verified | not yet verified | needs a reachable deployment |
| VS Code | OAuth, or a device token header | not yet verified | not yet verified | needs a reachable deployment |
| Cursor | OAuth, or a device token header | not yet verified | not yet verified | needs a reachable deployment |

## Check a client

1. Deploy with `LB_OAUTH=on`.
2. Either list the client's metadata host or turn registration on.
3. Add `{LB_PUBLIC_URL}/mcp/{workspace}` in the client, consent, and call `whoami`.
4. Wait more than an hour, so that the access token expires, and call again. This exercises the refresh.
5. Disconnect in Connected apps and check that the client is refused.
6. Record which registration it used. The audit log shows `oauth.register` for DCR; a CIMD client's id is its URL on
   the OAuth screen.
