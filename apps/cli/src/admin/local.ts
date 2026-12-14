// SPDX-License-Identifier: Apache-2.0
// The local target of `admin` and `rotate-keys`: the database file and the master key from the environment, opened in
// this process. The admin commands run the SAME admin routes as the server, in process, so there is one implementation
// of every rule (roles, validation, audit) and the CLI is only a client of it.
import { readFileSync, statSync } from 'node:fs';
import { KeyRing, MasterKeyError } from '@livesearch-bridge/auth';
import {
  type FetchLike,
  type Logger,
  outboundFetch,
  systemClock,
  type ToolDefinition,
  webCryptoRandom,
} from '@livesearch-bridge/core';
import { type AppEnv, adminRoutes } from '@livesearch-bridge/http-app';
import { createSqlStorage, type Storage, type UserRow } from '@livesearch-bridge/storage';
import { openSqlite } from '@livesearch-bridge/storage-sqlite';
import { Hono } from 'hono';

export class LocalError extends Error {
  override readonly name = 'LocalError';
}

type Env = Readonly<Record<string, string | undefined>>;

/** The master keys from `LB_MASTER_KEY` or `LB_MASTER_KEY_FILE` (never both). Errors name the setting, not the key. */
export async function loadKeyRing(env: Env, warn: (text: string) => void): Promise<KeyRing> {
  const inline = env['LB_MASTER_KEY'];
  const file = env['LB_MASTER_KEY_FILE'];
  const hasInline = inline !== undefined && inline.trim() !== '';
  const hasFile = file !== undefined && file.trim() !== '';
  if (hasInline && hasFile) throw new LocalError('Set LB_MASTER_KEY or LB_MASTER_KEY_FILE, not both.');
  if (!hasInline && !hasFile) {
    throw new LocalError(
      'No master key: set LB_MASTER_KEY_FILE to a file holding the key (or LB_MASTER_KEY). Generate one with: openssl rand -base64 32',
    );
  }
  let text = inline ?? '';
  if (hasFile) {
    try {
      text = readFileSync(file as string, 'utf8');
      if (process.platform !== 'win32' && (statSync(file as string).mode & 0o077) !== 0) {
        warn('LB_MASTER_KEY_FILE is readable by other users; restrict it with chmod 600.');
      }
    } catch {
      throw new LocalError('LB_MASTER_KEY_FILE cannot be read.');
    }
  }
  try {
    return await KeyRing.fromText(text);
  } catch (error) {
    if (error instanceof MasterKeyError) throw new LocalError(error.message);
    throw error;
  }
}

export interface LocalContext {
  readonly storage: Storage;
  readonly ring: KeyRing;
  readonly path: string;
  close(): Promise<void>;
}

export async function openLocal(env: Env, warn: (text: string) => void): Promise<LocalContext> {
  const ring = await loadKeyRing(env, warn);
  const path =
    env['LB_DB_PATH'] !== undefined && env['LB_DB_PATH'] !== ''
      ? env['LB_DB_PATH']
      : './livesearch-bridge.db';
  const driver = openSqlite(path);
  const storage = createSqlStorage(driver);
  try {
    await storage.migrate();
  } catch (error) {
    await driver.close();
    throw error;
  }
  return { storage, ring, path, close: () => storage.close() };
}

/** The operator of a local session: `--as` (id or email), otherwise the only enabled owner. */
export async function localOperator(storage: Storage, as: string | undefined): Promise<UserRow> {
  const users = await storage.listUsers();
  if (as !== undefined) {
    const wanted = as.toLowerCase();
    const found = users.find((u) => u.id === as || u.email === wanted);
    if (found === undefined) throw new LocalError('--as does not name a user (use an id or an email).');
    if (found.disabledAt !== null || found.role === 'member') {
      throw new LocalError('--as must name an enabled owner or admin.');
    }
    return found;
  }
  const owners = users.filter((u) => u.role === 'owner' && u.disabledAt === null);
  if (owners.length === 0) {
    throw new LocalError('This database has no owner yet. Run: livesearch-bridge admin init');
  }
  if (owners.length > 1)
    throw new LocalError('There are several owners: say which one acts with --as <id|email>.');
  return owners[0] as UserRow;
}

export interface LocalApp {
  fetch(request: Request): Promise<Response> | Response;
}

/** The admin routes mounted at `/admin/v1` with a middleware that stands in for bearer authentication. */
export function localApp(options: {
  readonly local: LocalContext;
  readonly operator: UserRow;
  readonly tools: readonly ToolDefinition[];
  readonly logger: Logger;
  readonly fetch?: FetchLike;
}): LocalApp {
  const { local, operator } = options;
  const now = systemClock.now();
  const app = new Hono<AppEnv>();
  app.use('*', async (c, next) => {
    c.set('requestId', crypto.randomUUID());
    c.set('clientAddress', 'local');
    c.set('principal', {
      user: operator,
      token: {
        id: 'local-cli',
        userId: operator.id,
        name: 'local cli',
        prefix: 'localcli',
        hash: '',
        createdAt: now,
        expiresAt: now + 3_600_000,
        lastUsedAt: null,
        revokedAt: null,
      },
    });
    await next();
  });
  app.route(
    '/admin/v1',
    adminRoutes({
      storage: local.storage,
      ring: local.ring,
      fetch: options.fetch ?? outboundFetch,
      clock: systemClock,
      random: webCryptoRandom,
      logger: options.logger,
      tools: options.tools,
    }),
  );
  return app;
}
