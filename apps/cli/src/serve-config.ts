// SPDX-License-Identifier: Apache-2.0
// Configuration of `livesearch-bridge serve` (ADR-0015, docs/guide/configuration.md). Environment variables only; the
// stdio scope settings (LB_API_KEY, LB_CONFIG, ...) are not accepted here, since the server's scopes live in its
// database. An unknown LB_* name fails startup. Errors never contain key material: master keys are reported by
// position only.
import { readFileSync, statSync } from 'node:fs';
import {
  IDENTITY_SECRET_NAMES,
  IDENTITY_SETTING_NAMES,
  type IdentitySettings,
  MasterKeyError,
  parseMasterKeys,
} from '@livesearch-bridge/auth';
import {
  DEFAULT_WRITES_PER_HOUR,
  type DeprecatedConfig,
  deprecationWarnings,
  HARD_LIMITS,
  type Limits,
  type OtlpSettings,
} from '@livesearch-bridge/core';
import { identityFrom, otlpFrom, webhookHostsFrom } from '@livesearch-bridge/http-app';
import {
  allowedHostsFrom,
  allowedOriginsFrom,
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
  'LB_TASKS',
  'LB_APPS',
  'LB_CALL_BUDGET',
  'LB_WRITES_PER_HOUR',
  'LB_LIMITS_DEFAULT_ROWS',
  'LB_LIMITS_MAX_ROWS',
  'LB_LIMITS_RESPONSE_BYTES',
  'LB_LIMITS_TIMEOUT_MS',
  'LB_TEST_ENDPOINT',
  'LB_OTLP_ENDPOINT',
  'LB_OTLP_HEADERS',
  'LB_WEBHOOK_HOSTS',
  // Sign-in and the panel (ADR-0017): the settings, and the three client secrets that also come from a file.
  ...(IDENTITY_SETTING_NAMES as readonly string[]),
  ...(IDENTITY_SECRET_NAMES as readonly string[]).map((n) => `${n}_FILE`),
] as readonly string[];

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
  /** Writes claimed per hour over the whole deployment (ADR-0021). */
  readonly writesPerHour: number;
  readonly cache: boolean;
  /** `LB_TASKS` and `LB_APPS` (ADR-0025). */
  readonly tasks: boolean;
  readonly apps: boolean;
  readonly logLevel: 'debug' | 'info' | 'warn' | 'error';
  readonly endpointOverride: string | undefined;
  /** `LB_WEBHOOK_HOSTS` (ADR-0022); empty: monitor webhooks are off. */
  readonly webhookHosts: readonly string[];
  /** Absent: telemetry is off (ADR-0023). */
  readonly otlp?: OtlpSettings | undefined;
  /** Sign-in and the panel (ADR-0017); `undefined` when no provider and no token sign-in is configured. */
  readonly identity: IdentitySettings | undefined;
  /** True when a `LB_*_CLIENT_SECRET_FILE` is readable by group or other (POSIX); `serve` warns. */
  readonly identitySecretFileOpen: boolean;
  /** One line for each deprecated setting in use (names only); `serve` warns. */
  readonly deprecations?: readonly string[];
}

const HOST_RE = /^[A-Za-z0-9.:[\]-]{1,255}$/;
const LOOPBACK_HOSTS = ['127.0.0.1', 'localhost', '::1', '[::1]'];

export function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.includes(host.toLowerCase()) || /^127\.\d+\.\d+\.\d+$/.test(host);
}

function checkUnknownEnv(env: Env): void {
  const unknown = Object.keys(env).filter(
    (k) =>
      k.startsWith('LB_') && !SERVE_ENV_KEYS.includes(k) && !IGNORED_PREFIXES.some((p) => k.startsWith(p)),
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
  return { hosts: allowedHostsFrom('LB_SERVE_ALLOWED_HOSTS', given), isDefault: false };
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

/** The identity settings, with each `<secret>_FILE` read into the secret it stands for. Never both forms of one secret. */
function identityEnv(
  env: Env,
  readFile: (path: string) => string,
  modeOf: (path: string) => number | undefined,
): { env: Env; open: boolean } {
  const out: Record<string, string | undefined> = { ...env };
  let open = false;
  for (const name of IDENTITY_SECRET_NAMES) {
    const file = (env[`${name}_FILE`] ?? '').trim();
    if (file === '') continue;
    if ((env[name] ?? '').trim() !== '') throw new ConfigError(`Set ${name} or ${name}_FILE, not both.`);
    try {
      out[name] = readFile(file);
    } catch {
      throw new ConfigError(`${name}_FILE points at a file that cannot be read.`);
    }
    const mode = modeOf(file);
    if (mode !== undefined && (mode & 0o077) !== 0) open = true;
  }
  return { env: out, open };
}

export function loadServeConfig(
  env: Env,
  readFile: (path: string) => string = (p) => readFileSync(p, 'utf8').trim(),
  modeOf: (path: string) => number | undefined = fileMode,
  deprecated?: readonly DeprecatedConfig[],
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
  const ident = identityEnv(env, readFile, modeOf);
  const identity = identityFrom(ident.env, { allowLoopbackIdp: endpointOverrideFrom(env) !== undefined });
  // The panel's own host is always accepted, so setting LB_PUBLIC_URL is enough behind a reverse proxy.
  const publicHost = identity === undefined ? undefined : new URL(identity.publicUrl).host.toLowerCase();
  const allowedHosts =
    publicHost === undefined || hosts.includes(publicHost) ? hosts : [...hosts, publicHost];
  const keyFile = (env['LB_MASTER_KEY_FILE'] ?? '').trim();
  const mode = keyFile === '' ? undefined : modeOf(keyFile);
  return {
    host,
    port,
    dbPath,
    masterKeys: masterKeys(env, readFile),
    allowedHosts,
    defaultHosts: isDefault,
    allowedOrigins: allowedOriginsFrom('LB_SERVE_ALLOWED_ORIGINS', list(env['LB_SERVE_ALLOWED_ORIGINS'])),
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
    writesPerHour: int('LB_WRITES_PER_HOUR', env['LB_WRITES_PER_HOUR'], DEFAULT_WRITES_PER_HOUR, 1_000),
    cache: oneOf('LB_CACHE', env['LB_CACHE']?.trim().toLowerCase(), ['on', 'off'] as const, 'on') === 'on',
    tasks: oneOf('LB_TASKS', env['LB_TASKS']?.trim().toLowerCase(), ['on', 'off'] as const, 'on') === 'on',
    apps: oneOf('LB_APPS', env['LB_APPS']?.trim().toLowerCase(), ['on', 'off'] as const, 'on') === 'on',
    logLevel: oneOf('LB_LOG_LEVEL', env['LB_LOG_LEVEL'], ['debug', 'info', 'warn', 'error'] as const, 'info'),
    endpointOverride: endpointOverrideFrom(env),
    otlp: otlpFrom(env),
    webhookHosts: webhookHostsFrom(env),
    identity,
    identitySecretFileOpen: ident.open,
    deprecations: deprecationWarnings({ env }, deprecated),
  };
}
