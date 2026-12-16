# ADR-0018: Members bring personal scopes with their own keys

- Status: Accepted (2026-12-16)
- Date: 2026-12-16

## Context

ADR-0017 listed a fourth owner decision: members bring their own storefront keys. Some people have a key that their
organization never gave to the team (a sandbox, a personal environment), and an administrator should not have to hold it
to let them use it. The workspace model of ADR-0014 has scopes that belong to a workspace and a grant that can only
narrow them, so it cannot express "this key is mine and only mine".

## Decision

1. **A personal scope belongs to one user.** It is a name, a Commerce configuration (Live Search or Catalog Service,
   environment, environment id, website, store, store view and customer group codes) and a key. Table `member_scopes`
   (migration 7): `id`, `user_id` (cascade delete), `name`, `config`, `sealed`, `hint`, `status`, `status_code`,
   `checked_at`, `created_at`, `updated_at`, unique on (`user_id`, `name`). The key is sealed like a credential
   (AES-256-GCM, associated data `lb:v1:member-scope:{id}`), so a sealed key cannot be moved to a credential row or to
   another person's record.
2. **A workspace allows them with a switch**, `workspaces.member_scopes` (default off, stored mode only, refused for a
   pass-through workspace). Turning it off leaves the rows in place and stops offering them.
3. **Effective access** is (workspace scopes narrowed by the grant) plus the user's own personal scopes. A personal
   scope whose name equals an available workspace scope is skipped: the workspace wins and nobody can shadow it. The
   grant's scope narrowing does not apply to personal scopes; groups, tools, budgets, quota and rate limits still do.
   They are loaded in the same single `loadAccess` round trip, and only the rows of the caller are ever selected.
4. **No override of a workspace scope.** There is no way to replace the key of a workspace scope with a personal one.
5. **Cache and limits are per personal scope.** The credential id of a personal scope is `member:{id}`, so the
   response-cache key and the rate-limit key (`credential:member:{id}`) never meet another user's, even when two people
   use the same names and the same configuration.
6. **Who manages what.** Every role manages only its own personal scopes through `/admin/v1/me/scopes` (list, create,
   change configuration, replace the key, check, delete), with a panel session only: a device token of any scope is
   refused like on every `/me` route. Creating, replacing the key and deleting need a recent sign-in. Owners and admins
   can list a person's scopes (`GET /users/{id}/member-scopes`: name, configuration, hint and status, never the key) and
   delete one (`DELETE /member-scopes/{id}`, audited). Acting on an owner's or admin's scopes needs the owner role, as for
   their tokens. Nobody, including an owner, can read a personal key back.
7. **Sealed-value coverage.** Key rotation, the scheduled re-seal job, the `unknownKids` boot check, the `keys`
   readiness check and the transfer bundle include personal scopes. The bundle carries them with their opened keys,
   inside the same encrypted file as the credentials, and an import seals them again under the target's first key.
8. **Self-service routes.** `GET /me/grants` (what the person is offered per workspace), `GET/POST /me/tokens` and
   `DELETE /me/tokens/{id}`: a person creates `mcp` tokens for themselves only, under the existing live-token cap and
   lifetime rules and with a recent sign-in. They can never mint an `admin` token.

## Where this deviates from the first design

- Personal scopes are Commerce, key-based scopes only. Commerce Optimizer scopes carry no key, so there is nothing
  personal to seal; an administrator can add them to a workspace.
- A person holds at most 10 personal scopes, and a check of one scope runs at most once every 10 seconds, so the form
  cannot be used to send a stream of requests upstream with someone's key.
- A personal scope that cannot be opened or no longer validates is left out (and logged) instead of failing the whole
  workspace, because it is the owner's own record and must not take the workspace down for others.
- `POST /me/scopes` needs at least one workspace the person is granted that allows personal scopes.
- The panel shows the switch on the workspace create and detail forms (stored workspaces only) and the state as
  "Personal scopes: allowed / not allowed"; it is also available in the admin API and in the CLI export.

## Consequences

- An owner has to trust that a workspace which allows personal scopes lets a member send requests upstream with a key
  the owner has not seen. The audit row names the personal scope (its name) and the calls count against the
  workspace's quota and budget.
- The database holds a second class of sealed values. A master key loss loses these too; a person re-enters the key.
- Schema version 7 adds a column and a table; it is forward-only like the others.
