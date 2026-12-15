// SPDX-License-Identifier: Apache-2.0
// Configuration of `livesearch-bridge serve` (ADR-0015, docs/guide/configuration.md). Environment variables only; the
// stdio scope settings (LB_API_KEY, LB_CONFIG, ...) are not accepted here, since the server's scopes live in its
// database. An unknown LB_* name fails startup. Errors never contain key material: master keys are reported by
// position only.
import { readFileSync, statSync } from 'node:fs';
import { MasterKeyError, parseMasterKeys } from '@livesearch-bridge/auth';
import { HARD_LIMITS, type Limits } from '@livesearch-bridge/core';
import {
  ConfigError,
  type Env,
  endpointOverrideFrom,
  IGNORED_PREFIXES,
  int,
  limitsFrom,
  list,
  oneOf,
} from './config.ts';

export const SERVE_ENV_KEYS = [
  'LB_SERVE_HOST',
  'LB_SERVE_PORT',
  'LB_DB_PATH',
  'LB_MASTER_KEY',
  'LB_MASTER_KEY_FILE',
  'LB_SERVE_ALLOWED_HOSTS',
  'LB_SERVE_ALLOWED_ORIGINS',
  'LB_TRUST_PROXY',
  'LB_AUDIT_RETENTION_DAYS',
  'LB_RATE_LIMIT_PER_MINUTE',
  'LB_CREDENTIAL_RATE_LIMIT_PER_MINUTE',
  'LB_LOG_LEVEL',
  'LB_CONCURRENCY',
  'LB_CACHE',
  'LB_CALL_BUDGET',
  'LB_LIMITS_DEFAULT_ROWS',
  'LB_LIMITS_MAX_ROWS',
  'LB_LIMITS_RESPONSE_BYTES',
  'LB_LIMITS_TIMEOUT_MS',
  'LB_TEST_ENDPOINT',
] as const;

export interface ServeConfig {
  readonly host: string;
  readonly port: number;
  readonly dbPath: string;
  /** Parsed master keys (the first seals). Never printed. */
  readonly masterKeys: readonly Uint8Array[];
  /** `Host` header values accepted (lower case, with the port). */
  readonly allowedHosts: readonly string[];
  /** True when LB_SERVE_ALLOWED_HOSTS was not set (the loopback default applies). */
  readonly defaultHosts: boolean;
  readonly allowedOrigins: readonly string[];
  readonly trustProxy: boolean;
  /** True when `LB_MASTER_KEY_FILE` is readable by group or other (POSIX); `serve` warns. */
  readonly masterKeyFileOpen: boolean;
  readonly auditRetentionDays: number;
  /** MCP requests per minute per device token; per user it is twice that. */
  readonly rateLimitPerMinute: number;
  /** Upstream requests per minute per stored credential. */
  readonly credentialRateLimitPerMinute: number;
  readonly limits: Limits;
  readonly concurrency: number;
  readonly cache: boolean;
  readonly logLevel: 'debug' | 'info' | 'warn' | 'error';
  readonly endpointOverride: string | undefined;
}

const HOST_RE = /^[A-Za-z0-9.:[\]-]{1,255}$/;
const ALLOWED_HOST_RE = /^(\[[0-9a-f:]+\]|[a-z0-9.-]+)(:[0-9]{1,5})?$/;
const LOOPBACK_HOSTS = ['127.0.0.1', 'localhost', '::1', '[::1]'];

export function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.includes(host.toLowerCase()) || /^127\.\d+\.\d+\.\d+$/.test(host);
}

function checkUnknownEnv(env: Env): void {
  const unknown = Object.keys(env).filter(
    (k) =>
      k.startsWith('LB_') &&
      !(SERVE_ENV_KEYS as readonly string[]).includes(k) &&
      !IGNORED_PREFIXES.some((p) => k.startsWith(p)),
  );
  if (unknown.length > 0) {
    throw new ConfigError(
      `Unknown setting${unknown.length === 1 ? '' : 's'} ${unknown.join(', ')} for serve. Valid: ${SERVE_ENV_KEYS.join(', ')}. (Scope settings such as LB_API_KEY belong to stdio mode; the server keeps its scopes in its database.)`,
    );
  }
}

function bool(name: string, value: string | undefined): boolean {
  return oneOf(name, value?.trim().toLowerCase(), ['true', 'false'] as const, 'false') === 'true';
}

/** The master keys from `LB_MASTER_KEY` or `LB_MASTER_KEY_FILE` (never both); errors name the setting, never a key.
 * Shared by `serve`, `admin` and `rotate-keys`. */
export function masterKeys(env: Env, readFile: (path: string) => string): Uint8Array[] {
  const inline = env['LB_MASTER_KEY'];
  const file = env['LB_MASTER_KEY_FILE'];
  const hasInline = inline !== undefined && inline.trim() !== '';
  const hasFile = file !== undefined && file.trim() !== '';
  if (hasInline && hasFile) {
    throw new ConfigError('Set LB_MASTER_KEY or LB_MASTER_KEY_FILE, not both.');
  }
  if (!hasInline && !hasFile) {
    throw new ConfigError(
      'A master key is required: set LB_MASTER_KEY (base64 of 32 random bytes; generate one with openssl rand -base64 32) or LB_MASTER_KEY_FILE.',
    );
  }
  let text = inline ?? '';
  if (hasFile) {
    try {
      text = readFile(file as string);
    } catch {
      throw new ConfigError('LB_MASTER_KEY_FILE points at a file that cannot be read.');
    }
  }
  try {
    return parseMasterKeys(text);
  } catch (error) {
    const where = hasFile ? 'LB_MASTER_KEY_FILE' : 'LB_MASTER_KEY';
    // MasterKeyError messages name a position, never key material.
    throw new ConfigError(
      `${where}: ${error instanceof MasterKeyError ? error.message : 'the master key is not valid.'}`,
    );
  }
}

function hostNames(env: Env, port: number): { hosts: string[]; isDefault: boolean } {
  const given = list(env['LB_SERVE_ALLOWED_HOSTS']);
  if (given === undefined) {
    return { hosts: [`localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`], isDefault: true };
  }
  const hosts = given.map((h) => h.toLowerCase());
  for (const h of hosts) {
    if (!ALLOWED_HOST_RE.test(h) || h.length > 255) {
      throw new ConfigError(
        'LB_SERVE_ALLOWED_HOSTS entries must be host names or addresses, with the port when it is not the default (no wildcards, schemes or paths).',
      );
    }
  }
  return { hosts: [...new Set(hosts)], isDefault: false };
}

function origins(env: Env): string[] {
  const given = list(env['LB_SERVE_ALLOWED_ORIGINS']) ?? [];
  for (const o of given) {
    let ok = false;
    try {
      const url = new URL(o);
      ok = (url.protocol === 'https:' || url.protocol === 'http:') && url.origin === o;
    } catch {
      ok = false;
    }
    if (!ok) {
      throw new ConfigError(
        'LB_SERVE_ALLOWED_ORIGINS entries must be origins such as https://app.example (scheme, host and optional port; no path, no trailing slash).',
      );
    }
  }
  return [...new Set(given)];
}

/** The permission bits of a file, or `undefined` where they mean nothing (Windows) or cannot be read. */
function fileMode(path: string): number | undefined {
  if (process.platform === 'win32') return undefined;
  try {
    return statSync(path).mode;
  } catch {
    return undefined;
  }
}

export function loadServeConfig(
  env: Env,
  readFile: (path: string) => string = (p) => readFileSync(p, 'utf8').trim(),
  modeOf: (path: string) => number | undefined = fileMode,
): ServeConfig {
  checkUnknownEnv(env);
  const host = (env['LB_SERVE_HOST'] ?? '').trim() || '127.0.0.1';
  if (!HOST_RE.test(host)) throw new ConfigError('LB_SERVE_HOST must be a host name or an IP address.');
  const port = int('LB_SERVE_PORT', env['LB_SERVE_PORT'], 8787, 65_535);
  const { hosts, isDefault } = hostNames(env, port);
  const dbPath = (env['LB_DB_PATH'] ?? '').trim() || './livesearch-bridge.db';
  // The server ceiling on the upstream requests of one tool call: core's hard limit unless LB_CALL_BUDGET lowers it.
  // Workspaces and grants default lower (the stdio default) and can be raised up to this ceiling, never above it.
  const callBudget = int(
    'LB_CALL_BUDGET',
    env['LB_CALL_BUDGET'],
    HARD_LIMITS.callBudget,
    HARD_LIMITS.callBudget,
  );
  const keyFile = (env['LB_MASTER_KEY_FILE'] ?? '').trim();
  const mode = keyFile === '' ? undefined : modeOf(keyFile);
  return {
    host,
    port,
    dbPath,
    masterKeys: masterKeys(env, readFile),
    allowedHosts: hosts,
    defaultHosts: isDefault,
    allowedOrigins: origins(env),
    trustProxy: bool('LB_TRUST_PROXY', env['LB_TRUST_PROXY']),
    masterKeyFileOpen: mode !== undefined && (mode & 0o077) !== 0,
    auditRetentionDays: int('LB_AUDIT_RETENTION_DAYS', env['LB_AUDIT_RETENTION_DAYS'], 90, 3650),
    rateLimitPerMinute: int('LB_RATE_LIMIT_PER_MINUTE', env['LB_RATE_LIMIT_PER_MINUTE'], 120, 100_000),
    credentialRateLimitPerMinute: int(
      'LB_CREDENTIAL_RATE_LIMIT_PER_MINUTE',
      env['LB_CREDENTIAL_RATE_LIMIT_PER_MINUTE'],
      600,
      1_000_000,
    ),
    limits: { ...limitsFrom(env), callBudget },
    concurrency: int('LB_CONCURRENCY', env['LB_CONCURRENCY'], 5, 25),
    cache: oneOf('LB_CACHE', env['LB_CACHE']?.trim().toLowerCase(), ['on', 'off'] as const, 'on') === 'on',
    logLevel: oneOf('LB_LOG_LEVEL', env['LB_LOG_LEVEL'], ['debug', 'info', 'warn', 'error'] as const, 'info'),
    endpointOverride: endpointOverrideFrom(env),
  };
}
