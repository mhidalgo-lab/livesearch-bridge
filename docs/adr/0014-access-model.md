# ADR-0014: Access model for the team server

- Status: Accepted (2026-12-14)
- Date: 2026-12-14

## Context

`livesearch-bridge serve` (phase 3) lets several people share stored storefront keys. ADR-0011 defines scopes for one
person on stdio. A server needs to say who may call which tools on which scopes, at what cost, and who may change
that. Phase 5 adds sign-in and a panel, and phase 6 OAuth, so the model must not depend on how a user authenticates.

## Decision

- **User**: a person, with one server-wide **role**:
  - `owner`: everything an admin can do, plus managing owners and admins and running master-key rotation. At least one
    owner always exists: the last owner cannot be demoted, disabled or deleted.
  - `admin`: manages credentials, scopes, workspaces, grants, members and their tokens, and reads the audit log.
  - `member`: no management rights and no access to the admin API. Their device tokens (scope `mcp`) are minted,
    listed and revoked by an admin or owner on their behalf until the panel (phase 5) lets them do it themselves.
  A role never grants tool access by itself: calling tools always needs a grant, for owners too.
- **Device token scope**: every device token carries a scope. `mcp` (the default) reaches `/mcp/*` only; `admin`
  reaches `/admin/*` only. An admin-scope token can be created only for an owner or admin, and it stops working the
  moment its user is demoted to member or disabled (the tokens are revoked in the same batch, and authentication
  checks the role again on every request). Only owners and admins create tokens, for others or for themselves. So a
  token pasted into an agent configuration (`mcp`) cannot administer the server, and an admin token is not for agent
  configurations. Both mismatches get the same generic `401` as any other authentication failure.
- **Workspace**: a URL-safe name (`/mcp/{workspace}`), a set of scopes, the tool groups it serves (an optional
  allow-list of tool names narrows them further), a per-call budget and an optional daily upstream request quota. Its
  mode is `stored` (scopes from storage, keys sealed at rest) or `pass-through` (P3-12: the request brings key and
  scope; nothing is stored). A workspace may be disabled.
- **Grant**: gives one user access to one workspace, at most one grant per pair. A grant may narrow the workspace:
  a subset of its scopes, of its groups, of its tool names, a lower call budget. Absent fields mean "as the workspace".
- **Effective access** = workspace ∩ grant: scopes in both, groups in both, tools in both lists (an absent list is
  "all"), call budget = the smaller one, still capped by the server hard limit (ADR-0009) and by tool cost (a tool
  whose cost exceeds the effective budget is not offered). A grant can never widen the workspace. A disabled user,
  a disabled workspace, an expired or revoked token, or a grant naming nothing that remains, gives no access, and
  the answer is the same `404 LB_NOT_FOUND` as for a workspace that does not exist, so names cannot be probed.
- The default scope of a call is the workspace's default if the grant keeps it, otherwise the first granted scope by
  name.
- The resolver loads the user, workspace, grant and scopes in **one storage round trip** and is a pure function of
  those rows, so the same code runs on SQLite (phase 3) and D1 (phase 4).

## Consequences

- The last-owner rule is enforced in SQL, in the same batch as the audit row and the change, so two concurrent
  requests cannot both remove an owner.

- Owners must grant themselves access to use tools; the CLI's `admin init` does this for the first workspace.
- Phase 5 adds identities (sign-in subjects) to users without changing grants. Members bringing their own key
  (phase 5) will be a grant-level credential override, a later ADR.
