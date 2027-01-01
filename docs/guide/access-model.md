# Access model: users, workspaces and grants

Who may call which tool, on which store, at what cost. This page is about the team server (`serve` and the Worker); on
stdio there is one user, and `LB_GROUPS`, `LB_TOOLS` and the configured scopes decide.

The design is in [ADR-0014](../adr/0014-access-model.md). The commands are in [managing the team server](admin.md).

## The pieces

| Piece | What it is |
|---|---|
| **Credential** | One storefront key, sealed in the database. Nobody can read it back. |
| **Scope** | One view of a catalog: data space, website, store, store view and customer group, and the credential it uses. |
| **Workspace** | What a team connects to, at `/mcp/{workspace}`: a set of scopes, the tool groups it offers, a call budget and an optional daily quota. |
| **User** | A person, with one role. |
| **Grant** | Lets one user into one workspace, and can narrow it. |
| **Device token** or **OAuth connection** | How a client proves which user it acts for. |

What a person reaches in a workspace is the workspace **and** their grant: scopes in both, groups in both, tools in both,
and the smaller budget. A grant can never widen its workspace.

## Roles

| Role | May |
|---|---|
| **owner** | Everything. Only an owner creates, promotes, demotes, disables or deletes owners and admins, manages their tokens, stores [admin key pairs](admin.md#admin-key-pairs-owners-only) and decides who gets the `admin` and `writes` groups. |
| **admin** | Manage credentials, scopes, workspaces, grants, members and their tokens, and read the audit log. |
| **member** | Nothing but their own things: their tokens, connected apps, sessions and personal scopes, in the panel. |

The last enabled owner cannot be demoted, disabled or deleted, however many requests race.

**A role never gives access to tools.** Calling tools always takes a grant, for owners too.

## Tokens

Every device token has a **scope**:

- `mcp` (the default) goes into a client's configuration and reaches `/mcp/*` only.
- `admin` reaches `/admin/*` only. It exists only for owners and admins, and is revoked when its user is demoted to member
  or disabled. Never put one in an assistant's configuration.

A token lives 90 days by default (1 to 365). An unknown, expired or revoked token and a token of the wrong scope all get the
same `401`.

## Tool groups

Groups are `core`, `search`, `catalog`, `diagnostics`, `admin` and `writes`. A workspace offers the first four unless you
choose otherwise.

- **`admin`** (synonyms, rules, facet configuration, analytics) is opt-in, given by an owner, and not available in
  pass-through workspaces. See [admin tools](admin-tools.md).
- **`writes`** needs four switches, and a person approves every change. See [writes](writes.md).
- A grant with no groups of its own gets every group of the workspace **except** those two: an owner names them in the
  grant.

A tool list on the workspace or on the grant narrows further, by tool name.

## Grants

There is one grant per user and workspace. A grant may name a subset of the workspace's scopes, groups and tools, a lower
call budget and its own daily quota. What it leaves out is as the workspace has it.

A person without a grant, a disabled workspace and a workspace that does not exist all get the same `404`, so nobody can
probe for names. The one exception is an app connected with OAuth: on the workspace its own connection names, it gets
`403` with `insufficient_scope`, so that the app can ask the person to connect again. Changes apply to the next request, also for connected apps.

## Budgets and quotas

A workspace has a per-call budget and an optional daily quota of upstream requests (UTC day,
counted in the database, and enforced atomically). When the quota is used up a tool call fails with `LB_BUDGET_EXHAUSTED`;
`whoami` shows the workspace, the effective call budget, the quota and today's use, the environment id and store codes,
but not the storefront key's hint.

A grant can carry its own daily quota (`--daily-quota N`, or the grant's page), counted next to the
workspace's: a request must fit both, and a request one of them refuses counts against neither. Without a grant quota the
use of tool calls and resource reads is still counted, so one set in the afternoon includes the morning's (argument
completion counts for the person only while a grant quota is set). The count belongs to the person in that
workspace, not to the grant: removing a grant and giving it again does not restart the day. `whoami` shows the grant
quota and your use today next to the workspace's.

### Tools the budget hides

A tool whose declared cost (the most upstream requests one call makes, retries not counted) is above the
effective call budget is not offered. `whoami` lists those tools by name (`hiddenByBudget`, and a note), on stdio and on
the team server alike, so a missing tool has a stated reason. The effective budget is the smallest of the workspace
budget, the grant budget and the server's `LB_CALL_BUDGET`, and on a Cloudflare Worker also of what one HTTP request may
spend ([plans and limits](cloudflare.md#plans-and-limits)).

## Personal scopes

A workspace can let its members add scopes with their own storefront keys, usable by them alone. See
[personal scopes](admin.md#my-access-connect-and-personal-scopes).

## Pass-through workspaces

A workspace in `pass-through` mode stores no key: each request carries its own, and nothing is stored or logged. A device
token is still required. The request headers are checked like configuration; a bad one gets `400` naming the header (never
its value):

| Header | Required | Default |
|---|---|---|
| `LB-Api-Key` | yes | storefront API key, 8 to 512 visible ASCII characters |
| `LB-Environment-Id` | yes | data space id |
| `LB-Environment` | no | `production` (or `sandbox`) |
| `LB-Api` | no | `catalog-service` (or `search`; Commerce Optimizer is not available this way) |
| `LB-Website-Code` / `LB-Store-Code` / `LB-Store-View-Code` | no | `base` / `main_website_store` / `default` |
| `LB-Customer-Group` | no | `0` |

The audit row keeps only the first 8 hex characters of the key's fingerprint. The response cache never shares an entry
between two keys. A stored workspace ignores these headers.
