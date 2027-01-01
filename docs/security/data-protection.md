# Data protection inventory

What the team server stores, in which class, for how long, and what deleting does. The database is one SQLite file
(`LB_DB_PATH`, mode 0600, WAL mode, so `-wal` and `-shm` files beside it hold the same data). Schema:
`packages/storage/src/migrations.ts`; access: `packages/storage/src/sql-storage.ts`.

Classes: **secret** (opens something), **personal** (identifies or describes a person), **operational** (configuration
and counters; confidential to the deployment, not secret).

## Tables

| Table | Columns | Class | Retention | Deleted by |
|---|---|---|---|---|
| `schema_version` | `version`, `name`, `applied_at` | operational | Forever | n/a |
| `settings` | `key`, `value` | operational | `oauth.dcr` (`on` / `off`, ADR-0019) is the one key written; changed by an owner, audited | n/a |
| `users` | `id`, `email`, `name`, `role`, `disabled_at`, `created_at` | **personal** (`email`, `name`); operational (rest) | Until deleted. A disabled user stays | `admin users delete`: removes the user, their tokens, grants and identities (cascade). Audit rows keep the user id |
| `identities` | `provider`, `subject` (the provider's stable id, never shown by the admin API), `user_id`, `created_at` | **personal** | Until unbound (`DELETE /admin/v1/identities/{id}`) | With the user |
| `sessions` | `id`, `user_id`, `hash` (SHA-256 of the cookie secret), `csrf`, `provider`, `created_at`, `last_seen_at`, `auth_at`, `expires_at`, `revoked_at`, `token_id` | **secret-derived** (`hash`, `csrf`) and **personal** (when a person worked). The admin API returns neither `hash` nor `csrf` | Dead rows (revoked or expired) are purged a day after they end, whenever a new session is created and by the scheduled job (Worker) or the periodic purge (`serve`). A token sign-in session also records `token_id` and ends with that token | With the user |
| `login_transactions` | `state_hash`, `binding_hash`, `provider`, sealed PKCE verifier and nonce, `next`, optional `setup_hash` and re-authentication user, `expires_at` | **secret-derived**; operational | Consumed at the callback; expired rows are purged when a transaction is created (10 minutes) and by the scheduled job or periodic purge | n/a |
| `setup_codes` | `hash` (SHA-256), `user_id`, `created_by`, `expires_at`, `used_at` | **secret-derived** | Used or expired codes are purged a day later (opportunistically when a code is created, and by the scheduled job or periodic purge) | With the user |
| `oauth_clients` (ADR-0019) | `id` (the CIMD URL or `lbc_…`), `kind`, `name` (text from the client: untrusted), `redirect_uris`, `auth_method`, `secret_hash` (SHA-256 of a DCR client's secret), `created_at`, `updated_at`, `last_used_at`, `grant_types`, `approved_at` (when an owner approved a DCR client) | operational; **secret-derived** (`secret_hash`, never returned by the admin API) | A CIMD row is written at consent; a DCR client never used for a connection is purged 1 hour after registration, and one with no live connection unused for 30 days | `DELETE /admin/v1/oauth/clients` (owner), which also removes its connections and their tokens |
| `oauth_codes` | `hash` (SHA-256), client, user, workspace, `redirect_uri`, `resource`, `challenge`, `expires_at` | **secret-derived** | Consumed at the token endpoint; expired rows are purged by the scheduled job or periodic purge (2 minutes) | With the user, workspace or client |
| `oauth_connections` | `id`, `user_id`, `client_id`, `workspace_id`, `client_name`, `created_at`, `last_used_at`, `expires_at`, `revoked_at`, `revoked_reason`, `code_hash` | **personal** (which app a person connected, and when it was last used) and operational | Live for at most 90 days; revoked or expired rows are purged 30 days after they end | The person ("Connected apps"), an owner or admin, `/oauth/revoke`, the client's deletion, the user's deletion (cascade) |
| `oauth_tokens` | `prefix` (public), `hash`, `kind`, `created_at`, `expires_at`, `rotated_at`, `replaced_by`, `grace_by`, `revoked_at` | **secret-derived** (SHA-256 of 256-bit random values) | Purged once expired (access 1 hour, refresh 30 days), a week after a refresh token's rotation, or once its connection is revoked | With the connection |
| `credentials` | `sealed` | **secret** (sealed under the master key; a storefront key, or an admin key pair of kind `admin-key-pair`, ADR-0020, which holds an API key and an RSA private key) | Until deleted or replaced | `admin credentials delete` (refused while a scope uses it) |
| | `hint` (last four characters of the key), `name`, `kind`, `gateway` (admin key pairs), `status`, `status_code`, `checked_at` | operational (the hint is a small part of a secret: treat as internal) | | |
| `member_scopes` (ADR-0018) | `sealed` | **secret** (sealed under the master key, bound to the record) | Until deleted or replaced | The person (`DELETE /me/scopes/{id}`), an owner or admin (`DELETE /member-scopes/{id}`), or the user's deletion (cascade) |
| | `hint` (last four characters), `name` (free text the person chose), `config` (environment id and store codes), `status`, `status_code`, `checked_at`, `user_id` | **personal** (the name and what a person uses) and operational | | |
| `scopes` | `config` (environment id, environment type, API kind, website, store, store view and customer group codes), `credential_id` | operational (the environment id identifies a tenant: internal) | Until deleted | `admin scopes delete`; removes its place in workspaces |
| `workspaces`, `workspace_scopes` | names, mode, groups, tool list, budget, quota, default scope, disabled flag | operational | Until deleted | `admin workspaces delete`: also removes its scope links, grants and usage rows. Audit rows keep the workspace id |
| `grants` | who may use which workspace, with narrowing | operational (it links a person to what they may reach) | Until deleted | With the user or the workspace |
| `device_tokens` | `prefix` (public), `hash` | **secret-derived**: SHA-256 of a 256-bit random value, not reversible, but whoever has the hash cannot use it as a token | Revoked and expired tokens stay until the user is deleted (nothing purges them) | With the user |
| | `scope` (`mcp` or `admin`), `name` (free text the creator chose), `created_at`, `expires_at`, `last_used_at`, `revoked_at`, `issued_by` (the user who created it) | **personal** (a name such as "Ada's laptop"; last-used reveals when a person worked) | | |
| `changes` (ADR-0021) | the item before and after (synonym terms, rule content), a preview of search results, scope, tool, `requester_id`, `decided_by`, times, status, outcome, `nonce_hash` (SHA-256) | operational; it links a person to what they changed; the hash is **secret-derived** | 90 days; 7 when nobody approved it | The purge job, and with the workspace. On stdio the same table is in the user's own file (`LB_WRITES_DB`) |
| `mcp_tasks` (ADR-0025) | `id`, `user_id`, `workspace_id`, `principal` (user, workspace, token or connection id, pass-through key fingerprint), `tool`, `scopes` (names with fingerprints), `status`, `progress`, `message` (our words), `result` (the tool result, **with catalog text**, at most 256 KiB, not encrypted), times | operational; **catalog content** in `result` | 10 minutes; purged by the scheduled job or periodic purge. On stdio in memory only | With the user or the workspace. Not exported |
| `monitors` (ADR-0022) | name, scope, schedule, saved queries (phrases, category paths, expected SKUs), rules, rule state (counts, broken rules and SKUs), `paused_reason`, `created_by` | operational; holds text a manager typed, which may name catalog items | Until deleted | `admin monitors delete`, and with the workspace |
| | `sealed` (webhook URL and signing secret), `webhook_host` | **secret** (sealed, bound to the monitor); operational (host) | Until replaced or removed | As above |
| `monitor_outbox` (ADR-0029) | a webhook body that is not delivered yet: ids, counts, statuses, rules, query positions, our own codes | operational; no catalog text | Until delivered or dropped, tried for a day | With the monitor |
| `monitor_runs` (ADR-0022) | time, status, error code, request count, result counts and ranks, transitions (rules, query positions, expected SKUs), delivery status | operational | At most 200 per monitor, and none older than `LB_AUDIT_RETENTION_DAYS` | The purge job, and with the monitor |
| `audit` | `at`, `request_id`, `user_id`, `token_id`, `connection_id` (the OAuth connection of a tool call, ADR-0019), `workspace_id`, `scopes` (names), `action`, `name` (tool or admin action), `target` (record id), `arg_names`, `upstream_requests`, `duration_ms`, `outcome`, `key_fingerprint` (8 hex characters, pass-through only), `session_id` (the panel session that made the request, null for a device token) | **personal** (it says who used what, when) and operational. Holds no argument value, key, search phrase or catalog text | `LB_AUDIT_RETENTION_DAYS` (default 90, at most 3650): purged at start-up and every 6 hours; `admin audit purge --older-than-days N` by hand | Rows have no foreign keys: deleting a user, token or workspace leaves its rows with the old id. With the user's row gone nothing in the database maps that id to a name or email |
| `usage` | `workspace_id`, `day`, `calls`, `upstream_requests` | operational | One row per workspace and day; purged with the audit retention (`LB_AUDIT_RETENTION_DAYS`) by the same job | With the workspace |
| `grant_usage` (ADR-0026) | `workspace_id`, `user_id`, `day`, `calls`, `upstream_requests` | **personal** (how much a person used a workspace on a day) and operational | Purged with the audit retention (`LB_AUDIT_RETENTION_DAYS`) by the same job | With the user or the workspace |
| `tool_usage` | `workspace_id`, `day`, `tool`, `calls`, `upstream_requests` | operational (counts only, no user, no argument) | Purged with the audit retention (`LB_AUDIT_RETENTION_DAYS`) by the same scheduled job, in bounded chunks | With the workspace |

## Not stored

- Tool argument values, upstream responses, search phrases, catalog text (but for the result of a [task](../guide/tasks.md), readable for 10 minutes and deleted soon after). The response cache is process memory only
  (bounded to about 128 MiB of estimated heap, 30 seconds for searches and 10 minutes for metadata) and is empty after a
  restart.
- Pass-through keys: held for one request.
- The master key: configuration of the host, not data.
- The client IP address: used in memory by the failed-login throttle and the OAuth rate limits, and discarded.
- The addresses a client metadata host resolves to (`serve`): checked in memory before the fetch, never stored.
- Client metadata documents: cached in process memory (at most 500, 5 minutes; failures 30 seconds); only the name and redirect URIs reach `oauth_clients`, at consent.

## What deletion does and does not do

- `DELETE` removes the row from the live tables. SQLite keeps the freed space in the file and in the WAL until it is
  reused or the database is vacuumed, and **backups keep everything they held when they were taken.** Deleting a user
  or a credential is therefore not erasure in the forensic sense. For a leaked storefront key the remedy is to revoke
  it at the source, then replace it (`admin credentials set-key`); for a person's request to be forgotten, delete the
  user, let the audit rows age out (or `audit purge`), and let old backups expire on your normal schedule.
- Audit rows are append-only history by design; the only removal is by age. A row keeps the ids of things that no
  longer exist.
- Every admin deletion writes its own audit row first, in the same transaction.

## Moving a database (transfer bundle)

Monitors and their history are not copied (ADR-0022): create them again on the target, which also makes new webhook
secrets.

`admin export` copies users (personal: name, email), their sign-in identities (provider and subject: personal, not secret; never sessions, logins in flight, setup codes or any OAuth table: clients connect again after a move), credentials (storefront keys and admin key pairs) and members' personal scopes (secret: opened and sealed inside the bundle), scopes,
workspaces, grants and device-token hashes into one encrypted file. It does not copy the audit log, usage counters or
revoked and expired tokens. The bundle is a **backup-class artifact**: it holds every storefront key and admin key pair, protected by
the transfer key alone. Keep the transfer key apart from the bundle, delete both after the import, and treat a bundle
that was ever stored unencrypted next to its key as a copy of the plain keys. After an import the Worker's database
holds the same classes of data as `serve` does, sealed under the Worker's master key.

## Backups

- Back up with SQLite's online mechanisms, not by copying a live file: `sqlite3 db ".backup 'copy.db'"` or
  `VACUUM INTO 'copy.db'` (both give a consistent snapshot while the server runs; copying `*.db` without its `-wal`
  can lose recent writes). Steps in the [self-hosting guide](../guide/self-hosting.md#backups).
- A backup holds sealed keys, personal data and the audit log. Give it the same permissions as the database (0600),
  encrypt it at rest, and do not store the master key in the same place: the database and the master key together open
  every stored storefront key.
- A restore needs the master key that sealed the data (the keys named by `kid`). Without it, the credentials are
  unrecoverable and must be entered again; users, workspaces, grants and the audit log are still usable.
- Test a restore: start `serve` on the copy and check `/readyz`.
- Backups should expire on the schedule you promise people for deleted accounts.

## Residual risks

- Disk, swap, core dumps and snapshots of the host can contain opened keys and the master key ring while the server
  runs; encrypt the volume and disable core dumps for the service.
- Whoever can read both the database file and the master key (including through the container runtime or the host)
  can read every stored storefront key; see T26 and T28 in the [threat model](../THREAT_MODEL.md).
