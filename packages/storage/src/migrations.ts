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
