# Use it from claude.ai and your phone

claude.ai and the Claude mobile apps cannot hold a device token. They connect to a team server with OAuth: you add the
server once on claude.ai, and sign in on your own server.

> **Not checked with the real apps yet.** The server's side of this flow is tested with the official MCP SDK client. Nobody
> has recorded a run with claude.ai or the mobile apps, so their screens may differ from what is written here. See
> [client compatibility](../reference/client-compatibility.md).

## What you need

- A team server on a public `https:` address, on [Node or Docker](self-hosting.md) or on [Cloudflare](cloudflare.md).
  claude.ai connects from the internet, so a server on your own network only is out of its reach.
- [Sign-in](identity-providers.md) working: you can open `https://bridge.example.com/admin`.
- A user with a [grant](access-model.md#grants) on a workspace.

## 1. Turn OAuth on (operator)

Set `LB_OAUTH=on` and restart or redeploy. Then let the client identify itself, in one of two ways:

- **List its metadata host** in `LB_OAUTH_CLIENT_METADATA_HOSTS`, if the client's documentation names the address of its
  client metadata document. This is the tighter choice.
- **Open registration** on the panel's *OAuth* screen (owners). The client registers itself, and an owner then approves it
  on the same screen. Close registration again afterwards.

Both are explained in [how clients identify themselves](oauth.md#how-clients-identify-themselves).

If Cloudflare Access or another gateway protects the host, let the client's own requests through
([which paths](identity-providers.md#cloudflare-access)).

## 2. Add the server on claude.ai

1. In claude.ai, open the settings for connectors and add a custom connector.
2. Paste the workspace address: `https://bridge.example.com/mcp/team`. The panel's *Connect* page shows yours.
3. claude.ai opens your server's consent page. Sign in if it asks.
4. Check the page before you choose **Allow**: the name of the client, the address its tokens go to, the workspace and the
   tools. A client that registered itself is labelled as unverified.
5. If the page says that the application awaits approval, ask an owner to approve it, and start again.

## 3. Use it on the phone

The mobile apps are expected to use the connectors of your claude.ai account, so there should be nothing to install or type
on the phone. Start a conversation and ask *"Which store am I connected to?"*. The answer comes from `whoami`.

Good questions for a phone:

- "What does a guest see for *rain jacket*?"
- "Why doesn't SKU *ABC-123* show up in *women/jackets*?"

[Write tools](writes.md) work too if you have them: the change waits on the panel, where you approve it.

## If you lose the phone

Open *Connected apps* in the panel from another device and choose **Disconnect**. It takes effect at once. An owner or
admin can do it for you on the *OAuth* screen.

A connection also ends by itself: after 30 days without use, and 90 days after you allowed it. You then connect again.

## When it does not work

See [OAuth troubleshooting](oauth.md#troubleshooting).
