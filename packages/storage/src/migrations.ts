// SPDX-License-Identifier: Apache-2.0
// Forward-only schema migrations in the SQLite dialect that D1 also accepts. Each migration is applied in one
// `batch` together with its version row, so a crash leaves the database at a whole version. Never edit a released
// migration: add a new one.
import type { SqlDriver, SqlStatement } from './types.ts';

export interface Migration {
  readonly version: number;
  readonly name: string;
  readonly statements: readonly string[];
}

export const MIGRATIONS: readonly Migration[] = Object.freeze([
  {
    version: 1,
    name: 'configuration',
    statements: [
      `CREATE TABLE schema_version (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at INTEGER NOT NULL
      )`,
      `CREATE TABLE settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      )`,
      `CREATE TABLE users (
        id TEXT PRIMARY KEY,
        email TEXT UNIQUE,
        name TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'member')),
        disabled_at INTEGER,
        created_at INTEGER NOT NULL
      )`,
      `CREATE TABLE identities (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
        provider TEXT NOT NULL,
        subject TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        UNIQUE (provider, subject)
      )`,
      `CREATE INDEX identities_user ON identities (user_id)`,
      `CREATE TABLE credentials (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        kind TEXT NOT NULL CHECK (kind IN ('storefront-key')),
        sealed TEXT NOT NULL,
        hint TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('unknown', 'ok', 'failed')),
        status_code TEXT,
        checked_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
      `CREATE TABLE scopes (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        config TEXT NOT NULL,
        credential_id TEXT REFERENCES credentials (id) ON DELETE RESTRICT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
      `CREATE INDEX scopes_credential ON scopes (credential_id)`,
      `CREATE TABLE workspaces (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        mode TEXT NOT NULL CHECK (mode IN ('stored', 'pass-through')),
        groups TEXT NOT NULL,
        tools TEXT,
        call_budget INTEGER NOT NULL,
        daily_quota INTEGER,
        default_scope TEXT,
        disabled_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
      `CREATE TABLE workspace_scopes (
        workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
        scope_id TEXT NOT NULL REFERENCES scopes (id) ON DELETE CASCADE,
        PRIMARY KEY (workspace_id, scope_id)
      )`,
      `CREATE INDEX workspace_scopes_scope ON workspace_scopes (scope_id)`,
    ],
  },
  {
    version: 2,
    name: 'access',
    statements: [
      `CREATE TABLE grants (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
        user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
        scopes TEXT,
        groups TEXT,
        tools TEXT,
        call_budget INTEGER,
        created_at INTEGER NOT NULL,
        UNIQUE (workspace_id, user_id)
      )`,
      `CREATE INDEX grants_user ON grants (user_id)`,
      `CREATE TABLE device_tokens (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        prefix TEXT NOT NULL,
        hash TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        last_used_at INTEGER,
        revoked_at INTEGER
      )`,
      `CREATE UNIQUE INDEX device_tokens_prefix ON device_tokens (prefix)`,
      `CREATE INDEX device_tokens_user ON device_tokens (user_id)`,
    ],
  },
  {
    version: 3,
    name: 'audit-and-usage',
    statements: [
      // No foreign keys: audit rows outlive the users, tokens and workspaces they mention.
      `CREATE TABLE audit (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        at INTEGER NOT NULL,
        request_id TEXT NOT NULL,
        user_id TEXT,
        token_id TEXT,
        workspace_id TEXT,
        scopes TEXT NOT NULL,
        action TEXT NOT NULL CHECK (action IN ('tool', 'admin', 'auth')),
        name TEXT NOT NULL,
        target TEXT,
        arg_names TEXT NOT NULL,
        upstream_requests INTEGER NOT NULL,
        duration_ms INTEGER NOT NULL,
        outcome TEXT NOT NULL,
        key_fingerprint TEXT
      )`,
      `CREATE INDEX audit_at ON audit (at)`,
      `CREATE INDEX audit_workspace ON audit (workspace_id, id)`,
      `CREATE INDEX audit_user ON audit (user_id, id)`,
      `CREATE TABLE usage (
        workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
        day TEXT NOT NULL,
        calls INTEGER NOT NULL DEFAULT 0,
        upstream_requests INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (workspace_id, day)
      )`,
    ],
  },
  {
    version: 4,
    name: 'token-scope-and-audit-action-index',
    statements: [
      // Existing tokens become `mcp` tokens: an admin token must be issued again (ADR-0014).
      `ALTER TABLE device_tokens ADD COLUMN scope TEXT NOT NULL DEFAULT 'mcp' CHECK (scope IN ('mcp', 'admin'))`,
      `CREATE INDEX audit_action ON audit (action, id)`,
    ],
  },
  {
    version: 5,
    name: 'identity-and-sessions',
    statements: [
      // At most one identity per provider and user (ADR-0017); the email is never the key.
      `CREATE UNIQUE INDEX identities_user_provider ON identities (user_id, provider)`,
      // `token_id`: a session minted by token sign-in ends with its token (revoked or expired).
      `CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
        hash TEXT NOT NULL UNIQUE,
        csrf TEXT NOT NULL,
        provider TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        auth_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        revoked_at INTEGER,
        token_id TEXT REFERENCES device_tokens (id) ON DELETE CASCADE
      )`,
      `CREATE INDEX sessions_token ON sessions (token_id) WHERE token_id IS NOT NULL`,
      // Keyset paging of a user's sessions, newest first.
      `CREATE INDEX sessions_user ON sessions (user_id, created_at, id)`,
      `CREATE TABLE login_transactions (
        state_hash TEXT PRIMARY KEY,
        provider TEXT NOT NULL,
        sealed TEXT NOT NULL,
        binding_hash TEXT NOT NULL,
        next TEXT NOT NULL,
        setup_hash TEXT,
        reauth_user_id TEXT,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      )`,
      `CREATE INDEX login_transactions_expires ON login_transactions (expires_at)`,
      // No foreign key on user_id: a code may name no user yet (the first owner).
      `CREATE TABLE setup_codes (
        id TEXT PRIMARY KEY,
        hash TEXT NOT NULL UNIQUE,
        user_id TEXT,
        created_by TEXT,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        used_at INTEGER,
        used_by TEXT
      )`,
      `ALTER TABLE audit ADD COLUMN session_id TEXT`,
    ],
  },
  {
    version: 6,
    name: 'audit-viewer-and-tool-usage',
    statements: [
      // Filtered audit pages (newest first, keyset on id) stay bounded: each filter has an index that ends in id.
      `CREATE INDEX audit_name ON audit (name, id)`,
      `CREATE INDEX audit_outcome ON audit (outcome, id)`,
      // "Errors only": a partial index of the rows that are not ok, so the filter never walks the ok rows.
      `CREATE INDEX audit_errors ON audit (id) WHERE outcome <> 'ok'`,
      // Calls and upstream requests per workspace, day and tool; written in the batch of recordToolCall.
      `CREATE TABLE tool_usage (
        workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
        day TEXT NOT NULL,
        tool TEXT NOT NULL,
        calls INTEGER NOT NULL DEFAULT 0,
        upstream_requests INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (workspace_id, day, tool)
      )`,
      // Range reads over all workspaces, and the retention purge, go by day.
      `CREATE INDEX tool_usage_day ON tool_usage (day)`,
      `CREATE INDEX usage_day ON usage (day)`,
    ],
  },
  {
    version: 7,
    name: 'member-scopes',
    statements: [
      // ADR-0018: a workspace may allow members to bring personal scopes with their own keys.
      `ALTER TABLE workspaces ADD COLUMN member_scopes INTEGER NOT NULL DEFAULT 0 CHECK (member_scopes IN (0, 1))`,
      `CREATE TABLE member_scopes (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        config TEXT NOT NULL,
        sealed TEXT NOT NULL,
        hint TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('unknown', 'ok', 'failed')),
        status_code TEXT,
        checked_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE (user_id, name)
      )`,
    ],
  },
  {
    version: 8,
    name: 'oauth',
    statements: [
      // ADR-0019. A CIMD row caches the client's document (upserted at consent); a DCR row is the registration.
      `CREATE TABLE oauth_clients (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL CHECK (kind IN ('cimd', 'dcr')),
        name TEXT,
        redirect_uris TEXT NOT NULL,
        auth_method TEXT NOT NULL CHECK (auth_method IN ('none', 'client_secret_basic', 'client_secret_post')),
        secret_hash TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        last_used_at INTEGER,
        grant_types TEXT NOT NULL DEFAULT '["authorization_code","refresh_token"]',
        approved_at INTEGER
      )`,
      // The registration cap counts by kind; the purge of unused registrations walks by creation time.
      `CREATE INDEX oauth_clients_kind ON oauth_clients (kind, created_at)`,
      `CREATE TABLE oauth_codes (
        hash TEXT PRIMARY KEY,
        client_id TEXT NOT NULL REFERENCES oauth_clients (id) ON DELETE CASCADE,
        user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
        workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
        redirect_uri TEXT NOT NULL,
        resource TEXT NOT NULL,
        challenge TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      )`,
      `CREATE INDEX oauth_codes_expires ON oauth_codes (expires_at)`,
      `CREATE INDEX oauth_codes_client ON oauth_codes (client_id)`,
      `CREATE INDEX oauth_codes_user ON oauth_codes (user_id)`,
      `CREATE INDEX oauth_codes_workspace ON oauth_codes (workspace_id)`,
      `CREATE TABLE oauth_connections (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
        client_id TEXT NOT NULL REFERENCES oauth_clients (id) ON DELETE CASCADE,
        workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
        client_name TEXT,
        created_at INTEGER NOT NULL,
        last_used_at INTEGER,
        expires_at INTEGER NOT NULL,
        revoked_at INTEGER,
        revoked_reason TEXT,
        code_hash TEXT
      )`,
      // One live connection per (user, client, workspace): a new consent replaces the old one in the same batch.
      `CREATE UNIQUE INDEX oauth_connections_live ON oauth_connections (user_id, client_id, workspace_id)
        WHERE revoked_at IS NULL`,
      // A user's list and the cap count; the list across users (admins) by creation time.
      `CREATE INDEX oauth_connections_user ON oauth_connections (user_id, created_at, id)`,
      `CREATE INDEX oauth_connections_created ON oauth_connections (created_at, id)`,
      `CREATE INDEX oauth_connections_client ON oauth_connections (client_id)`,
      `CREATE INDEX oauth_connections_workspace ON oauth_connections (workspace_id)`,
      `CREATE INDEX oauth_connections_code ON oauth_connections (code_hash) WHERE code_hash IS NOT NULL`,
      `CREATE INDEX oauth_connections_expires ON oauth_connections (expires_at)`,
      `CREATE INDEX oauth_connections_revoked ON oauth_connections (revoked_at) WHERE revoked_at IS NOT NULL`,
      // `replaced_by` marks which rotation won (the claim the inserts of the same batch check); `grace_by` the one
      // pair a just-rotated token may still mint inside the reuse grace (a client racing itself).
      `CREATE TABLE oauth_tokens (
        id TEXT PRIMARY KEY,
        connection_id TEXT NOT NULL REFERENCES oauth_connections (id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK (kind IN ('access', 'refresh')),
        prefix TEXT NOT NULL UNIQUE,
        hash TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        rotated_at INTEGER,
        replaced_by TEXT,
        revoked_at INTEGER,
        grace_by TEXT
      )`,
      `CREATE INDEX oauth_tokens_connection ON oauth_tokens (connection_id)`,
      // Rotated refresh tokens are kept a while for reuse detection, then purged by rotation time.
      `CREATE INDEX oauth_tokens_rotated ON oauth_tokens (rotated_at) WHERE rotated_at IS NOT NULL`,
      `CREATE INDEX oauth_tokens_expires ON oauth_tokens (expires_at)`,
      `ALTER TABLE audit ADD COLUMN connection_id TEXT`,
    ],
  },
  {
    version: 9,
    name: 'admin-credentials',
    statements: [
      // ADR-0020: a credential may be an admin key pair (kind `admin-key-pair`, gateway set) and a scope may point at
      // one. SQLite cannot change a CHECK constraint, so `credentials` is rebuilt. Dropping the parent while scopes
      // reference it would trip ON DELETE RESTRICT, so the references are set aside in a plain table, cleared, and put
      // back (no PRAGMA, which D1 does not allow inside a batch). All of it is one batch: one transaction.
      `CREATE TABLE credentials_v9 (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        kind TEXT NOT NULL CHECK (kind IN ('storefront-key', 'admin-key-pair')),
        sealed TEXT NOT NULL,
        hint TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('unknown', 'ok', 'failed')),
        status_code TEXT,
        checked_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        gateway TEXT CHECK (gateway IN ('production', 'sandbox')),
        CHECK ((kind = 'admin-key-pair') = (gateway IS NOT NULL))
      )`,
      `INSERT INTO credentials_v9 (id, name, kind, sealed, hint, status, status_code, checked_at, created_at, updated_at)
        SELECT id, name, kind, sealed, hint, status, status_code, checked_at, created_at, updated_at FROM credentials`,
      `CREATE TABLE scope_credentials_v9 AS SELECT id, credential_id FROM scopes WHERE credential_id IS NOT NULL`,
      `UPDATE scopes SET credential_id = NULL WHERE credential_id IS NOT NULL`,
      `DROP TABLE credentials`,
      `ALTER TABLE credentials_v9 RENAME TO credentials`,
      `UPDATE scopes SET credential_id = (SELECT credential_id FROM scope_credentials_v9 WHERE id = scopes.id)
        WHERE id IN (SELECT id FROM scope_credentials_v9)`,
      `DROP TABLE scope_credentials_v9`,
      `ALTER TABLE scopes ADD COLUMN admin_credential_id TEXT REFERENCES credentials (id) ON DELETE RESTRICT`,
      `CREATE INDEX scopes_admin_credential ON scopes (admin_credential_id) WHERE admin_credential_id IS NOT NULL`,
      // A storefront key is never an admin credential and the reverse, whatever path writes the row.
      `CREATE TRIGGER scopes_credential_kind_insert BEFORE INSERT ON scopes
        WHEN (NEW.credential_id IS NOT NULL
              AND (SELECT kind FROM credentials WHERE id = NEW.credential_id) <> 'storefront-key')
          OR (NEW.admin_credential_id IS NOT NULL
              AND (SELECT kind FROM credentials WHERE id = NEW.admin_credential_id) <> 'admin-key-pair')
        BEGIN SELECT RAISE(ABORT, 'credential kind mismatch'); END`,
      `CREATE TRIGGER scopes_credential_kind_update BEFORE UPDATE OF credential_id, admin_credential_id ON scopes
        WHEN (NEW.credential_id IS NOT NULL
              AND (SELECT kind FROM credentials WHERE id = NEW.credential_id) <> 'storefront-key')
          OR (NEW.admin_credential_id IS NOT NULL
              AND (SELECT kind FROM credentials WHERE id = NEW.admin_credential_id) <> 'admin-key-pair')
        BEGIN SELECT RAISE(ABORT, 'credential kind mismatch'); END`,
    ],
  },
  {
    version: 10,
    name: 'writes',
    statements: [
      // ADR-0021: both switches are off until an owner turns them on.
      `ALTER TABLE scopes ADD COLUMN admin_writes INTEGER NOT NULL DEFAULT 0 CHECK (admin_writes IN (0, 1))`,
      `ALTER TABLE workspaces ADD COLUMN write_policy TEXT NOT NULL DEFAULT 'off'
        CHECK (write_policy IN ('off', 'requester', 'requester-prompt', 'second-person'))`,
      // Who issued a device token; NULL: issued before this version. A token somebody else than its user or an owner
      // issued never carries the admin or writes group.
      `ALTER TABLE device_tokens ADD COLUMN issued_by TEXT`,
      // What the person consented to for a connected app: 0 no writes, 1 propose, 2 propose and approve in the app.
      // Existing connections never consented to writes.
      `ALTER TABLE oauth_codes ADD COLUMN writes_consent INTEGER NOT NULL DEFAULT 0 CHECK (writes_consent IN (0, 1, 2))`,
      `ALTER TABLE oauth_codes ADD COLUMN admin_withheld INTEGER NOT NULL DEFAULT 0 CHECK (admin_withheld IN (0, 1))`,
      `ALTER TABLE oauth_connections ADD COLUMN writes_consent INTEGER NOT NULL DEFAULT 0 CHECK (writes_consent IN (0, 1, 2))`,
      `ALTER TABLE oauth_connections ADD COLUMN admin_withheld INTEGER NOT NULL DEFAULT 0 CHECK (admin_withheld IN (0, 1))`,
      // No foreign keys: stdio uses the same table with workspace NULL and requester 'local'. A workspace's changes are
      // deleted with it in code.
      `CREATE TABLE changes (
        id TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        status TEXT NOT NULL
          CHECK (status IN ('pending', 'applying', 'applied', 'failed', 'unknown', 'rejected', 'expired')),
        requester_id TEXT NOT NULL,
        workspace_id TEXT,
        scope_name TEXT NOT NULL,
        write_key TEXT NOT NULL,
        tool TEXT NOT NULL,
        target TEXT NOT NULL,
        target_key TEXT NOT NULL,
        item_id TEXT NOT NULL,
        before_item TEXT,
        after_item TEXT,
        base_hash TEXT NOT NULL,
        live INTEGER NOT NULL CHECK (live IN (0, 1)),
        warnings TEXT NOT NULL,
        preview TEXT,
        undo_of TEXT,
        nonce_hash TEXT,
        decided_by TEXT,
        decided_at INTEGER,
        via TEXT CHECK (via IN ('elicitation', 'page')),
        finished_at INTEGER,
        outcome TEXT
      )`,
      // The lock of a target: one change of it is being applied at a time, whatever writes the row.
      `CREATE UNIQUE INDEX changes_applying ON changes (target_key) WHERE status = 'applying'`,
      // A workspace's list, newest first.
      `CREATE INDEX changes_list ON changes (workspace_id, created_at, id)`,
      // The pending cap of a person.
      `CREATE INDEX changes_pending ON changes (requester_id, workspace_id) WHERE status = 'pending'`,
      // The hourly limit counts claims of the whole table.
      `CREATE INDEX changes_claimed ON changes (decided_at) WHERE via IS NOT NULL`,
      // The hourly creation limit of a person.
      `CREATE INDEX changes_by_requester ON changes (requester_id, created_at)`,
      // The retention purge walks by creation time.
      `CREATE INDEX changes_created ON changes (created_at)`,
    ],
  },
  {
    version: 11,
    name: 'grant-quotas',
    statements: [
      // ADR-0026: a daily upstream-request quota of one grant; NULL: none.
      `ALTER TABLE grants ADD COLUMN daily_quota INTEGER`,
      // Keyed by workspace and user, not by grant: a grant removed and given again the same day keeps its count.
      `CREATE TABLE grant_usage (
        workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
        user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
        day TEXT NOT NULL,
        calls INTEGER NOT NULL DEFAULT 0,
        upstream_requests INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (workspace_id, user_id, day)
      )`,
      `CREATE INDEX grant_usage_user ON grant_usage (user_id, day)`,
      `CREATE INDEX grant_usage_day ON grant_usage (day)`,
    ],
  },
  {
    version: 12,
    name: 'mcp-tasks',
    statements: [
      // ADR-0025: short-lived records of MCP tasks. `result` holds catalog text, capped in size and purged when the
      // task expires. A removed person or workspace takes its tasks with it.
      `CREATE TABLE mcp_tasks (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
        workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
        principal TEXT NOT NULL,
        tool TEXT NOT NULL,
        scopes TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('working', 'completed', 'failed', 'cancelled')),
        progress INTEGER NOT NULL,
        result TEXT,
        message TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        lease_until INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      )`,
      `CREATE INDEX mcp_tasks_user ON mcp_tasks (user_id, status)`,
      `CREATE INDEX mcp_tasks_expires ON mcp_tasks (expires_at)`,
      `CREATE INDEX mcp_tasks_workspace ON mcp_tasks (workspace_id)`,
    ],
  },
  {
    version: 13,
    name: 'monitors',
    statements: [
      // ADR-0022. `scope_id` has no foreign key on purpose: a removed scope pauses the monitor with a reason.
      `CREATE TABLE monitors (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
        scope_id TEXT NOT NULL,
        scope_name TEXT NOT NULL,
        name TEXT NOT NULL,
        interval_minutes INTEGER NOT NULL CHECK (interval_minutes IN (60, 360, 720, 1440, 10080)),
        input TEXT NOT NULL,
        rules TEXT NOT NULL,
        enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
        paused_reason TEXT,
        webhook_host TEXT,
        sealed TEXT,
        revision INTEGER NOT NULL,
        input_revision INTEGER NOT NULL,
        state TEXT NOT NULL,
        last_status TEXT,
        last_run_at INTEGER,
        next_run_at INTEGER NOT NULL,
        lease_token TEXT,
        lease_until INTEGER,
        created_by TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE (workspace_id, name)
      )`,
      `CREATE INDEX monitors_due ON monitors (next_run_at) WHERE enabled = 1 AND paused_reason IS NULL`,
      `CREATE TABLE monitor_runs (
        id TEXT PRIMARY KEY,
        monitor_id TEXT NOT NULL REFERENCES monitors (id) ON DELETE CASCADE,
        at INTEGER NOT NULL,
        input_revision INTEGER NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('ok', 'regressed', 'partial', 'error')),
        error_code TEXT,
        requests INTEGER NOT NULL,
        result TEXT NOT NULL,
        delivery TEXT
      )`,
      `CREATE INDEX monitor_runs_list ON monitor_runs (monitor_id, at)`,
      `CREATE INDEX monitor_runs_at ON monitor_runs (at)`,
    ],
  },
  {
    version: 14,
    name: 'monitor-outbox',
    statements: [
      // ADR-0029. Notifications not delivered yet; `id` is the id of the run that made one, or its own for a pause.
      `CREATE TABLE monitor_outbox (
        id TEXT PRIMARY KEY,
        monitor_id TEXT NOT NULL REFERENCES monitors (id) ON DELETE CASCADE,
        input_revision INTEGER NOT NULL,
        body TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        next_at INTEGER NOT NULL,
        attempts INTEGER NOT NULL
      )`,
      `CREATE INDEX monitor_outbox_due ON monitor_outbox (next_at)`,
    ],
  },
]);

export const LATEST_VERSION: number = MIGRATIONS[MIGRATIONS.length - 1]?.version ?? 0;

export interface MigrateOptions {
  /** Stop after this version (tests). Default: the latest. */
  readonly target?: number;
  readonly now?: () => number;
}

/** The version recorded in the database; 0 for a database without the version table. */
export async function currentVersion(driver: SqlDriver): Promise<number> {
  const table = await driver.all<{ name: string }>({
    sql: "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_version'",
  });
  if (table.length === 0) return 0;
  const rows = await driver.all<{ v: number | null }>({
    sql: 'SELECT MAX(version) AS v FROM schema_version',
  });
  return rows[0]?.v ?? 0;
}

/** Applies every pending migration, each in one batch with its version row; returns the resulting version. */
export async function migrate(driver: SqlDriver, options: MigrateOptions = {}): Promise<number> {
  const target = options.target ?? LATEST_VERSION;
  const now = options.now ?? Date.now;
  let version = await currentVersion(driver);
  if (version > LATEST_VERSION) {
    throw new Error(
      `database schema version ${version} is newer than this build knows (${LATEST_VERSION}); upgrade livesearch-bridge`,
    );
  }
  for (const m of MIGRATIONS) {
    if (m.version <= version || m.version > target) continue;
    const statements: SqlStatement[] = [
      ...m.statements.map((sql): SqlStatement => ({ sql })),
      {
        sql: 'INSERT INTO schema_version (version, name, applied_at) VALUES (?, ?, ?)',
        params: [m.version, m.name, now()],
      },
    ];
    try {
      await driver.batch(statements);
    } catch (error) {
      // A concurrent process may have applied it first; the batch then rolled back whole.
      if ((await currentVersion(driver)) >= m.version) {
        version = m.version;
        continue;
      }
      throw error;
    }
    version = m.version;
  }
  return version;
}
