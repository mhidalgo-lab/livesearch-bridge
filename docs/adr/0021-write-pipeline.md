# ADR-0021: Write pipeline

- Status: Accepted (2026-12-22)
- Date: 2026-12-22

## Context

ADR-0010 asks for a design before any write code: enablement, preview, diff, approval outside the model, audit and undo.
A write probe on a testing data space (`docs/RESEARCH.md` "Admin API") showed
what the admin API gives us:

- `synonyms` and `queryRules` **replace the whole list** of a store view. What the list leaves out is deleted. There is
  no version or other concurrency check, no per-item mutation and no delete mutation.
- `categoryRule` saves the one rule of a category and `deleteCategoryRule` deletes it. A category rule has no status: it
  is live as soon as it is saved.
- The answer to a write is `OK`. The service fills in defaults for fields a write leaves out.
- The key pair is the one the admin read tier uses (ADR-0020). It reaches every data space of the project.

The owner decided (2026-12-22): writes use the store's existing key pair; on the team server the person who asked
approves, and an owner can require a second person per workspace; both client elicitation and a panel page count as
approval; search rules and category rules are both covered; category-rule changes need one approval with a clear "live at
once" warning.

## Decision

### Four switches

A write tool is offered only when all of these hold. Each is off by default.

| | stdio | Team server |
|---|---|---|
| Group | `writes` in `LB_GROUPS` | `writes` in the workspace's groups and **named** in the person's grant (`groups: null` never includes it) |
| Credential | the scope's admin key pair (ADR-0020) | the same, attached by an owner |
| Scope | `writes: true` in the scope's `admin` block (`LB_ADMIN_WRITES=on` for the environment scope) | "allow writes" on the scope, owner only |
| Switch | `LB_WRITES=on` | the workspace's write policy, `off`, `requester`, `requester-prompt` or `second-person`, owner only |

Pass-through workspaces, personal scopes and Commerce Optimizer scopes never write. Giving or changing a grant that has
`writes` is the owner's alone, as for `admin`.

**People who hold `writes` or `admin` are managed by owners only.** An administrator who could mint a token for such a
person, or change their email or sign-in, could act as them, and even be both people of a `second-person` workspace. So
those actions are the owner's, checked in the statement that writes. A token issued by somebody who is neither its user nor
an owner does not carry the two groups. What was prepared before the grant does not help either: a first grant of one of
the groups ends the person's sessions, connected apps, codes, linked sign-ins and tokens issued by others, and they sign
in again with the email the owner sees. An administrator can still take
access away. In a workspace that writes, the tool list, the call budget, the default scope, enabling it again and deleting it are the
owner's too. An OAuth connection gets `writes` only when the person consented to it with writes on.

### A write tool only proposes

`defineWriteTool` takes a `plan` function that reads the current state and returns a `ChangePlan`. It cannot send a
mutation. The pipeline does the rest, the same for every tool:

1. **Plan.** Read the current state, compute the state after, and the diff. `dry_run: true` stops here.
2. **Propose.** Store a change: who, which workspace and scope, the touched item before and after, a hash of the whole
   list as read, and an expiry (30 minutes). The tool answers with the diff and how to approve.
3. **Approve.** A person sees the exact diff outside the model (below).
4. **Claim.** One atomic update moves the change from `pending` to `applying`, checks its expiry and the write limit, and
   writes the audit row in the same transaction. If that fails, nothing is sent. A change can be claimed once.
5. **Apply.** Read the list again. If its hash is not the one of the proposal, stop with `LB_CONFLICT`: somebody changed
   it. Otherwise send the whole list with the one item changed, **once**: a mutation is never retried.
6. **Verify.** Read the list back and compare. The outcome is `applied`, `failed` (the list is as before) or `unknown`
   (neither, or it could not be read), and it is stored and reported as such.

Only `applyChange` sends a mutation: the admin write client needs a ticket that a successful claim makes, and a write
document (`defineMutation`) is a different type that the read clients refuse.

### Approval

- The model can neither approve nor see a way to: no tool argument approves, and no tool applies a change by id.
- **Where a client's prompt counts.** On stdio it does: it is the only way to ask. On the team server it does not, unless
  an owner sets the workspace's policy to `requester-prompt`. The server cannot tell a person from a client that answers
  by itself, so with that policy an access token, or a connected app, equals write access. (Changed after the security
  audit of 2026-12-22 showed it; the first version accepted prompts in every `requester` workspace.)
- **Elicitation.** Where it counts and the client declares form elicitation, the tool returns an input request that shows the diff and
  asks for an explicit `approve: true`. It is bound to one change by a random nonce whose hash is stored with the change.
- **Panel page** (team server). `/admin/changes/{id}` shows the diff in a browser session. Approving needs a recent
  sign-in, the CSRF layers, and an approver who has the `writes` group, the tool and the scope at that moment. Only a
  session from an identity provider approves: device and OAuth tokens, and a session made from a token, are refused.
- `second-person` workspaces accept the page only, from somebody other than the requester.
- The access of the requester is checked again when a change is applied.
- **stdio without elicitation**: the tool answers with the preview and says the change cannot be applied from this client.
  There is no command-line approval, because an assistant with a shell could run it.
- A diff too long to show whole in an elicitation is not offered there. An approval never hides part of a change.

### What the tools refuse

- Search rules are created `INACTIVE`, or `ACTIVE` with a start in the future. Only an inactive rule can be deleted.
- The default rule is never changed. While a store view has a default rule that the rule list does not show, search-rule
  writes are refused, because replacing the list might drop it.
- Category rules with `applyToSubcategories`, and rules a category inherits, are read-only: what a write does to the
  categories below is not known, so undo could not be promised.
- A list with an item the bridge cannot send back exactly (no id, an unknown shape, a partial answer) is not written.

### Undo

The touched item before and after stays with the change for 90 days. `undo_change` proposes the opposite change through
the same pipeline, and is refused when the item is no longer as the change left it.

### Limits and storage

- Writes are counted where they are claimed, in the shared database, so the limit holds for the whole deployment on
  `serve` and on Workers alike: `LB_WRITES_PER_HOUR`, default 30, shared by all workspaces. A person may have at most 20
  pending changes and propose 60 an hour. Changes nobody approved are deleted after 7 days.
- Team server: table `changes`. stdio: the same store in a local SQLite file (`LB_WRITES_DB`, default under the user's
  state directory, mode 0600). Changes hold synonym terms and rules, not secrets; the audit log still holds no values.

## Consequences

- Hard rules 2, 8 and 9 are amended: write documents exist, made only by `defineMutation`; the declared cost of a write
  tool counts the plan and the apply; the registry accepts `write` and `destructive` tools in the `writes` group only.
- Between the second read and the mutation another writer can still be overwritten: the service has no check to close that
  window. The window is one request long, and the read-back reports the result.
- If the service adds a field to a rule or a synonym group, sending the list back would drop it. The schema contract test
  catches that when the snapshot is refreshed; the threat model lists it as a residual risk.
