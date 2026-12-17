# Connecting MCP clients with OAuth

Some clients cannot hold a static token: claude.ai on the web, the Claude mobile apps and several IDEs. They connect
to a remote MCP server only through the MCP authorization flow. With OAuth turned on, the team server (`serve` and
the Worker) runs that flow itself:

1. The client finds the authorization server from the workspace URL.
2. It sends the person to a consent page on your server.
3. It receives tokens for that one workspace.

Device tokens keep working beside OAuth, for scripts and for clients that take a static header.

The design is in [ADR-0019](../adr/0019-oauth-authorization-server.md), and the threats it answers are T48 to T55 in
the [threat model](../THREAT_MODEL.md).

## Turning it on

OAuth needs the panel. Configure sign-in first: `LB_PUBLIC_URL` must be set together with an identity provider or token
sign-in ([sign-in settings](configuration.md#sign-in-and-the-panel-serve-and-the-worker)). Then add these variables:

| Variable | Default | Meaning |
|---|---|---|
| `LB_OAUTH` | `off` | Set to `on` to serve the authorization server. When it is `off`, none of the OAuth routes exist, and `/mcp` answers a plain `Bearer` challenge. With `on` but no sign-in configured, the server refuses to start. |
| `LB_OAUTH_CLIENT_METADATA_HOSTS` | empty | Hosts that may serve client ID metadata documents (CIMD), as a comma-separated list of exact host names with an optional port, or `*`. When empty, CIMD is off. |

The issuer is the origin of `LB_PUBLIC_URL`. The server answers on these paths:

| Path | What |
|---|---|
| `/.well-known/oauth-authorization-server` | Authorization server metadata (RFC 8414). |
| `/.well-known/oauth-protected-resource/mcp/{workspace}` | Protected resource metadata (RFC 9728), one per workspace. |
| `/oauth/authorize` | The consent page. It needs a panel session, and sends a person without one to sign in first. |
| `/oauth/token`, `/oauth/revoke` | Token issue and revocation for clients. |
| `/oauth/register` | Dynamic client registration (DCR). It exists only while an owner has turned the registration switch on. |

### How clients identify themselves

A client presents its identity in one of two ways.

- **Client ID metadata document (CIMD).** The client's id is an `https:` URL, and your server fetches the document at
  that URL. It fetches only from the hosts you list, never follows a redirect, waits at most 5 seconds and reads at most
  64 KiB. A fetch happens only after a person has signed in on the consent page, never for an anonymous request.
  - List the hosts of the clients you use. The client's own documentation names the URL of its document.
  - With `*` (any host), IP addresses, `localhost`, single-label names and private suffixes such as `.local` and
    `.internal` are refused. On `serve`, the host is also resolved, and refused unless every address it resolves to is
    public; the connection then goes to one of those checked addresses, so a name that points into your network is never
    fetched. A Worker needs no such check, because its requests leave from Cloudflare's network. Listing hosts is still
    the safer choice: `*` lets any site on the internet present itself on your consent page.
  - At most 4 documents are fetched at once per server process or Worker isolate, and 1 per person. Past that, the page
    asks to try again in a moment.
- **Dynamic client registration (DCR).** The client registers itself at `/oauth/register` and receives a `lbc_…` id.
  Registration is **off** by default. An owner turns it on in the panel (*OAuth* screen, after a recent sign-in) or with
  `PUT /admin/v1/oauth/settings {"dcr": true}`. Each change is audited.
  - **A new registered client waits for an owner's approval.** Until then, its consent page says it awaits approval
    and nobody can connect it. Approve it on the *OAuth* screen (the client list shows "awaiting approval" and the
    settings show how many are waiting), or with `POST /admin/v1/oauth/clients/approve?id=lbc_…`. Approval needs an
    owner and a recent sign-in, and is audited. Approve only a client you recognise, whose redirect address you expect:
    its name is its own claim.
  - Each address may register 10 clients an hour, and everyone together 30 an hour. With the Rate Limiting binding on a
    Worker, both are 10 a minute per Cloudflare location.
  - At most 1 000 clients may be registered, at most 900 of them never connected.
  - A client that never connects is deleted after 1 hour. A client with no live connection, unused for 30 days, is
    deleted too.
  - A registered client asks for its grant types. Without `refresh_token`, it gets no refresh token.
  - Turn registration on for clients that do not support CIMD, and off again when you do not need it.
  - A change can take up to 30 seconds to reach every server process or Worker isolate.

## Connecting a client

The URL to give a client is the workspace URL:

```
{LB_PUBLIC_URL}/mcp/{workspace}
```

For example, `https://bridge.example.com/mcp/shop`. The client then goes through these steps:

1. It reads the metadata and opens your server's consent page in a browser.
2. You sign in, if you have no panel session.
3. The page names the client, where its tokens go (the redirect host), the workspace, the tools the connection will
   reach, and whether it replaces an earlier connection of the same client. A registered client is labelled
   "Unverified app, registered here" with its age, and its name is shown as the client's own claim. If the client's
   description changes while the page is open, the page is shown again when you answer.
4. You choose **Allow**. The client receives the tokens and can call tools.

A connection reaches exactly what you can reach in that workspace, and no other workspace. If your grant changes, the
connection follows it at once. If you lose access, the connection stops working: its token gets `403` on that
workspace, and refreshing it is refused.

## Connected apps

Every person sees their own connections on **Connected apps** (`/admin/connections`) and can disconnect them there.
Owners and admins also see every connection on the **OAuth** screen and can disconnect them, with the usual owner
boundary: an admin cannot disconnect an owner or another admin. Owners can also delete a client, which removes every
connection made through it.

| Limit | Value |
|---|---|
| Connections per person | 10. Connecting the same client to the same workspace again replaces the old connection. An 11th connection is refused on the consent page. |
| Access token | 1 hour |
| Refresh token | Rotated on every use. It expires after 30 days without use. Within 10 seconds of a rotation, the old token may be presented once more (a client that sent two refreshes at once) and gets a new pair. |
| Connection | 90 days from consent, after which the person consents again |
| Authorization code | 2 minutes, usable once |

These events end a connection at once:

- disconnecting it;
- the client revoking its own token;
- disabling or deleting the person;
- deleting the client;
- a refresh token used again more than 10 seconds after it was replaced (the server treats this as theft; inside
  those 10 seconds a repeat is refused but revokes nothing);
- an authorization code presented twice.

Changing a person's role does not end their connections. MCP access always depends on grants, never on the role.

## Abuse limits

These endpoints answer anyone: the metadata documents, `/oauth/token`, `/oauth/revoke` and `/oauth/register`.

- They allow cross-origin reads (`Access-Control-Allow-Origin: *`, never with credentials), because browser-based
  clients call them from their own origin. No other path does; the protected resource document allows it only on
  `/.well-known/oauth-protected-resource/mcp/{workspace}`.
- `/oauth/token`, `/oauth/revoke` and `/oauth/register` take a unit of a per-address limit, 60 a minute, before they
  touch storage. On a Worker this is the `RATE_LIMIT_OAUTH` binding; `RATE_LIMIT_OAUTH_REGISTER` limits registration.
- Each guess counts against the failure throttle: an unknown client, token or code, or a wrong secret. An expired or
  revoked token does not count, so the clients of many people behind one address are not throttled when tokens expire.
- Signed in, each person may open the consent page 60 times a minute.
- `GET /oauth/authorize` checks a request before asking anyone to sign in: a request that cannot succeed shows an error
  page instead.
- Past either limit, the answer is `429` with `Retry-After`, and nothing is written.
- The first refusals are written to the audit log. To see them, open the audit viewer with the name filter `oauth.*`,
  or follow the link on the OAuth screen.

As for sign-in, put a WAF or rate rule in front of `/oauth/*` on a public deployment.

## Client compatibility (P6-08)

**What the repository's tests check.** Each row below is exercised by a test that runs in CI.

| Client | Auth | `serve` (Node) | Worker | Status |
|---|---|---|---|---|
| MCP TypeScript SDK client (`@modelcontextprotocol/client` 2.5) | OAuth, CIMD | verified | not tested | `packages/http-app/test/oauth-sdk-client.test.ts`: discovery from the workspace URL, consent, PKCE, the code exchange with `iss`, tool calls through the transport's auth provider, and a refresh |
| MCP TypeScript SDK client (`@modelcontextprotocol/client` 2.5) | OAuth, DCR | verified | not tested | Same file: dynamic registration while the switch is on, then the same flow |
| A spec-following client (raw HTTP) | OAuth, CIMD and DCR | verified | verified (DCR) | `packages/http-app/test/oauth*.test.ts`; `apps/worker/test/oauth.e2e.test.ts` (workerd and D1: metadata, registration, PKCE flow, an MCP call, rotation, revocation) |
| Any client with a static header | Device token (`Authorization: Bearer lbt_…`) | verified | verified | The device-token suites of phases 3 and 4 |

The "verified" cells cover the protocol as this server implements it. They do not show how a named third-party client
behaves.

**Named clients, not yet verified against a reachable deployment.** Each of these rows needs someone to connect the
real client to an `https:` deployment and record the result here.

| Client | Expected auth | `serve` (Node) | Worker | Status |
|---|---|---|---|---|
| claude.ai (web) | OAuth (CIMD or DCR, whichever the client uses) | not yet verified | not yet verified | needs a reachable deployment |
| Claude mobile apps | OAuth, through connectors added on claude.ai | not yet verified | not yet verified | needs a reachable deployment |
| Claude Desktop | OAuth, or a device token in a local configuration | not yet verified | not yet verified | needs a reachable deployment |
| Claude Code | OAuth, or a device token in an `Authorization` header | not yet verified | not yet verified | needs a reachable deployment |
| VS Code | OAuth, or a device token header | not yet verified | not yet verified | needs a reachable deployment |
| Cursor | OAuth, or a device token header | not yet verified | not yet verified | needs a reachable deployment |

To verify a client:

1. Deploy with `LB_OAUTH=on`.
2. Either list the client's metadata host or turn registration on.
3. Add `{LB_PUBLIC_URL}/mcp/{workspace}` in the client, consent, and call `whoami`.
4. Wait more than an hour, so that the access token expires, and call again. This exercises the refresh.
5. Disconnect in Connected apps and check that the client is refused.
6. Record which registration it used. The audit log shows `oauth.register` for DCR; a CIMD client's id is its URL on
   the OAuth screen.

## Troubleshooting

- **The client says the server does not support OAuth.** Check `LB_OAUTH=on`, and that
  `{LB_PUBLIC_URL}/.well-known/oauth-authorization-server` answers. A `401` from `/mcp/{workspace}` should carry
  `WWW-Authenticate: Bearer resource_metadata="…"`.
- **The client cannot register.** Either list its metadata host in `LB_OAUTH_CLIENT_METADATA_HOSTS`, or turn
  registration on. After you turn it on, allow up to 30 seconds for the metadata to show `registration_endpoint`.
- **The consent page says "You have no access to this workspace".** The person has no grant on the workspace, or the
  workspace name in the URL is wrong. The page reads the same in both cases, on purpose.
- **The consent page refuses at 10 connections.** Disconnect one in Connected apps.
- **The page says the application is waiting for the owner's approval.** The client registered itself. An owner
  approves it on the OAuth screen; then try again.
- **The page says to try again in a moment.** The server is already fetching other clients' metadata documents, or
  you opened the page more than 60 times in a minute.
- **The client gets `403` with `insufficient_scope`.** The connection is valid, but its person no longer has access to
  the workspace. Restore the grant, or disconnect the app.
- **The page shows an error and does not go back to the client.** The client id or the redirect URI is unknown or
  does not match. The server does not redirect to an address it cannot vouch for.
- **The connection stops after a while.** Look in the audit log (`oauth.*`):
  - `oauth.refresh.reused` means the client presented an old refresh token. Reconnect, and check that only one copy of
    the client holds the connection.
  - Otherwise the connection may have reached 90 days, or someone disconnected it.
- **Cloudflare Access protects the whole host.** The client's own requests then stop at Access. Exclude
  `/.well-known/*`, `/oauth/token`, `/oauth/revoke`, `/oauth/register` and `/mcp/*` from the Access application. Keep
  `/admin` and `/oauth/authorize` behind it, if you use Access as the sign-in method.
- **A reverse proxy** must forward `Host` and `Origin` as received. It must not add CORS or caching headers to `/oauth`
  or `/.well-known`.
