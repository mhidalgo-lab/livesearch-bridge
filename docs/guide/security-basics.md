# Security basics

What livesearch-bridge protects you from, what it cannot, and what to do yourself. The full analysis is the
[threat model](../THREAT_MODEL.md).

## What it can do to your store

- **It reads, unless you turn writes on.** With only a storefront key it cannot change anything.
- **The storefront key is public by nature:** your shop sends it to every visitor's browser. It is still treated as a secret
  here, because it spends your search quota.
- **The admin key pair is different.** It can change every data space of its Commerce project. The bridge uses it to read
  unless you turn on writes, but anybody who copies it is not bound by that. Read
  [what the key pair can do](admin-tools.md#read-this-first-what-the-key-pair-can-do) before you add it.
- **Writes need four switches and a person.** A person approves each change after seeing the exact difference. See
  [what approval cannot protect against](writes.md#what-approval-cannot-protect-against).

## Text from the catalog is untrusted

A product name or description can hold text written to steer an assistant. Every string from the catalog reaches the
assistant inside a marked `<untrusted-data>` block, cleaned of control characters. That lowers the risk; it does not remove
it, because the assistant decides what to do with what it reads. So:

- Keep your client's approval prompts on for tools that act, from this server or another.
- Be careful when you combine the bridge with tools that can send data out or run commands.
- Read a proposed change before you approve it.

## On your machine

- Give the key as an environment variable of the client's configuration, or keep it in the
  [OS keychain](configuration.md#os-keychain). Never paste a key into a conversation.
- Do not commit a client configuration that holds a key or a token.
- Keep the admin private key file readable by you only (`chmod 600`); the server warns if others can read it.
- Logs go to stderr and never contain a key. `whoami` shows its last four characters.

## On a team server

1. Put TLS in front, and publish the port on loopback only ([reverse proxy](self-hosting.md#reverse-proxy)).
2. Keep the [master key](self-hosting.md#key-rotation) in a file, and its backup apart from the database backups. Whoever
   has both can open every stored key.
3. Give each person their own user and each device its own token. Tokens expire, and you can revoke one without touching the
   others.
4. Give people `mcp` tokens. Keep `admin` tokens out of assistants.
5. Grant only the scopes and tool groups a person needs ([access model](access-model.md)).
6. Set an allowlist if people sign in with a provider that anybody can join
   ([who may sign in](identity-providers.md#who-may-sign-in)).
7. Look at the [audit log](admin.md#audit) now and then. It names who called which tool, never what they searched for.

The self-hosting guide ends with a [checklist](self-hosting.md#checklist).

## What leaves the server

Requests go to Adobe's fixed Live Search hosts. Others happen only if you configure them: your identity provider, the
client metadata hosts of OAuth, [telemetry](telemetry.md) to one collector, and [monitor](monitors.md) webhooks to hosts you
list. Redirects are never followed. The project receives no usage data.

What is stored, for how long, and what deleting does: [data protection](../security/data-protection.md).

## If something leaks

| What | Do |
|---|---|
| Storefront key | Replace it in the Commerce Services Connector, then in the bridge (`admin credentials set-key`) |
| Admin key pair | [Rotate it](admin-tools.md#rotating-a-leaked-key-pair) |
| Device token | `admin tokens revoke`, or the *Tokens* screen |
| Phone or laptop with a connected app | *Connected apps* in the panel, **Disconnect** |
| Master key | [Rotate it](self-hosting.md#key-rotation), and replace the stored keys at their source |

## Before you install

[Verify the release](verify-release.md). To report a vulnerability, follow the [security policy](../../SECURITY.md); do not
open a public issue.
