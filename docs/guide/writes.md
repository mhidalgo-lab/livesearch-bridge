# Writes: changing synonyms and merchandising rules

The opt-in `writes` group lets an assistant **propose** changes to synonyms, search rules and category rules. A person
approves each one. It is off by default. Decisions: [ADR-0021](../adr/0021-write-pipeline.md).

Read [the risk of the key pair](#the-risk-of-the-key-pair) first.

## What the tools can change

| Tool | What it does | Live for shoppers when approved |
|---|---|---|
| `create_synonym_group` | Adds a one-way or equivalent synonym group. | Yes |
| `update_synonym_group` | Adds or removes terms, changes the anchor or type. | Yes |
| `delete_synonym_group` | Deletes one group. | Yes |
| `create_search_rule` | Adds a rule that pins, boosts, buries or hides SKUs for a search phrase. | No, unless scheduled (then at its start) |
| `update_search_rule` | Edits one rule. | Yes, if the rule is enabled |
| `set_search_rule_status` | Enables or disables one rule. | Yes |
| `delete_search_rule` | Deletes one disabled rule. | No |
| `set_category_rule` | Saves the one rule of a category. | **Yes, at once** |
| `delete_category_rule` | Deletes the rule of a category. | **Yes, at once** |
| `list_changes` | Lists proposed and applied changes. Writes nothing. | |
| `undo_change` | Proposes taking an applied change back. | As the change it undoes |

Full arguments are in the [tool reference](../reference/tools.md). Products, prices, facet configuration and store
settings cannot be changed.

Search rules and category rules differ. A new **search rule** is saved disabled. It can also be saved enabled with a
start at least 30 minutes ahead; it then goes live by itself, with no further approval. A **category rule** has no
disabled state. Once approved it is on the category page.

Some things are refused:

- The default search rule. While a store view has a default rule that the rule list does not show, no search rule is
  written.
- An enabled search rule cannot be deleted. Disable it first; that is its own approval.
- Category rules that apply to subcategories, and rules a category inherits, are read-only.
- A list with an item the bridge cannot send back exactly is not written at all.

## The four switches

Every one must be on. Each is off by default.

| Switch | stdio | Team server |
|---|---|---|
| Tool group | `writes` in `LB_GROUPS` (or `groups` in the file) | `writes` in the workspace's groups **and named** in the person's grant |
| Credential | the scope's [admin key pair](admin-tools.md) | the same, attached by an owner |
| Scope | `LB_ADMIN_WRITES=on`, or `writes: true` in the scope's `admin` block | **Allow writes** on the scope (owner only) |
| Writes | `LB_WRITES=on` | the workspace's **write policy**: off, the person who asked approves in the panel, the same but the MCP client's prompt counts too, or a second person approves (owner only) |

Pass-through workspaces, members' personal scopes and Commerce Optimizer scopes never write. A grant without a list of
groups never includes `writes`.

### On stdio

```sh
LB_GROUPS=core,search,catalog,diagnostics,admin,writes
LB_ADMIN_API_KEY=<the Services Connector API key>
LB_ADMIN_PRIVATE_KEY_FILE=/home/me/.config/lb/admin-key.pkcs8.pem
LB_ADMIN_GATEWAY=production
LB_ADMIN_WRITES=on
LB_WRITES=on
```

With a YAML file, each scope that may be written says so:

```yaml
scopes:
  shop:
    environmentId: 0a1b2c3d-0000-0000-0000-000000000000
    apiKey: ${LB_API_KEY}
    admin:
      apiKey: ${LB_ADMIN_API_KEY}
      privateKeyFile: /home/me/.config/lb/admin-key.pkcs8.pem
      writes: true
```

`LB_ADMIN_WRITES` does not apply with `LB_CONFIG`; `LB_WRITES` and the `writes` group still do.

When only some switches are set, the server starts without the write tools and says on stderr which are missing.
`livesearch-bridge doctor` shows the same, plus where changes are stored. It writes nothing to Live Search.

In the Claude Code plugin the settings are **Tool groups**, **Admin API key**, **Admin private key file**, **Admin
writes** and **Writes**. Leave them empty to keep writes off.

## How a change happens

1. The assistant calls a write tool. The bridge reads the current state and works out the change. With `dry_run: true`
   it stops here and shows it.
2. The change waits for 30 minutes. A person can have at most 20 waiting and propose 60 an hour.
3. A person sees the exact before and after and approves or rejects it.
4. The bridge reads the list again. If somebody else changed it, nothing is sent. Otherwise it sends the change once
   and reads the list back.

The assistant has no argument that approves, and no tool applies a change by its id. Catalog text cannot approve.

### Approval on stdio

Approval is an **elicitation**: a prompt your MCP client shows, with the diff and a yes or no, no by default. A client
without elicitation gets a preview only, and the change cannot be applied from it. There is no command-line approval,
because an assistant with a shell could run it. A change too long to show whole is not offered for approval: split it,
or make it in the Commerce admin.

### Approval on the team server

A change is approved on its page in the panel, `/admin/changes/{id}`. The tool answers with the link. The page needs a
browser session from an identity provider with a recent sign-in, and an approver who has the `writes` group, the tool and
the scope at that moment. Device tokens and OAuth tokens cannot approve there, nor can a session made from a token.

An owner chooses the workspace's **write policy**:

| Policy | Who approves |
|---|---|
| `off` | Nobody. No write tools. |
| `requester` | Anyone with write access to the scope, the person who asked included, on the page. |
| `requester-prompt` | The same, and the prompt of the MCP client counts too. |
| `second-person` | Somebody other than the person who asked, on the page. |

**With `requester-prompt`, an access token equals write access.** The server cannot tell a person from a client that
answers by itself, so a stolen token or a malicious connected app can approve its own change. Use it only where you
would hand out the key pair itself. A server without a panel, or whose people sign in to it with a token, has no other
way to approve.

People who hold `writes` (or `admin`) are managed by owners only: their tokens, email, sign-ins and being enabled again.
A token that an administrator issued for them does not carry these groups. A connected app gets the write tools only
after its person consented with writes on, so apps connected earlier must be connected again.

### What approval cannot protect against

- **A client that accepts prompts automatically removes the approval**, on stdio and under `requester-prompt`. Do not
  turn on auto-accept in a client that has write tools.
- An assistant that controls your signed-in browser can open the page and approve. Do not combine the two.
- On stdio, anyone who can run programs as your user can read the key pair and write without the bridge at all.
- A second person is a second user. An owner who makes two accounts for themselves can be both.

## Conflicts

Synonyms and search rules are saved as whole lists, and Live Search has no version check. The bridge compares the list
with what it read when the change was proposed. If it differs, it stops with `LB_CONFLICT` and writes nothing: propose
the change again. Only one change of a list is applied at a time.

A short window remains. If somebody else saves between the last read and the write, their edit can be overwritten.
Avoid editing the same list in the Commerce admin while you approve.

## Outcomes

| Status | Meaning |
|---|---|
| `applied` | Read back and as asked. Search results may take a few minutes to show it. |
| `failed` | Nothing changed. |
| `unknown` | **It may or may not have been made.** A timeout, a lost connection or a read-back that matches neither state. |
| `rejected`, `expired` | Nobody approved it. Nothing changed. Deleted after 7 days. |

The bridge never retries a write. After `unknown`, look at the current state (`list_synonyms`,
`get_merchandising_rule` or the Commerce admin) before doing anything. Repeating blindly can overwrite newer work.

## Undo

`undo_change` proposes the opposite change. It needs approval like any other. It is refused when the item was changed
again since. A deleted category rule comes back as a new rule. Changes can be undone for **90 days**.

## Rate limit

`LB_WRITES_PER_HOUR` approved changes per hour, default 30 (1 to 1000, on stdio and the team server alike). It is counted where changes are
stored, so processes that share a store share the limit. Over it, the answer is `LB_WRITE_LIMIT` and nothing is sent.
The change stays waiting until it expires.

## What is stored, and where

Each change keeps who asked and who decided, the scope, the tool, the item before and after (synonym terms or rule
content), a preview, the times and the outcome. It holds no keys. It is deleted after 90 days.

- **stdio:** a SQLite file, `LB_WRITES_DB` (an absolute path). The default is
  `$XDG_STATE_HOME/livesearch-bridge/changes.db` or `~/.local/state/livesearch-bridge/changes.db` on Linux,
  `~/Library/Application Support/livesearch-bridge/changes.db` on macOS and
  `%LOCALAPPDATA%\livesearch-bridge\changes.db` on Windows. The directory is created with mode 0700 and the file is
  kept at 0600. A file or directory that others can write is refused (not checked on Windows). The file is opened only
  when a write tool first needs it. If it cannot be opened, write tools fail with a message and reading tools keep
  working.
- **Team server:** the `changes` table of the server's database.

The audit log records approvals, rejections and results with the tool name, the change id and the scope. It holds no
terms or rule content.

Give each project its own `LB_WRITES_DB` if you run several stdio servers against different stores: they would
otherwise share one history and one hourly limit.

## The risk of the key pair

Writes use the Commerce project's Services Connector key pair. Adobe offers no narrower form of it. It can change
**every data space of the project**, not only the one you configured, through any part of the admin API.

The bridge sends only the four mutations for synonyms, search rules and category rules, only after an approval, and
only to the environment id in your configuration. That limits this program, not the key. Anyone who has the key file
can do everything the key can. Keep it in a file only you can read, outside any repository, turn writes on only where
you need them, and [rotate it](admin-tools.md#rotating-a-leaked-key-pair) if it may have leaked.
