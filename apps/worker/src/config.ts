// SPDX-License-Identifier: Apache-2.0
// Configuration of the Worker (ADR-0016): the `LB_*` variables and secrets of its environment. An unknown `LB_*` name
// fails the boot, as on `serve`. Errors name the setting, never a value; master keys are reported by position only.
import {
  IDENTITY_SETTING_NAMES,
  type IdentitySettings,
  MasterKeyError,
  parseMasterKeys,
} from '@livesearch-bridge/auth';
import {
  DEFAULT_WRITES_PER_HOUR,
  type DeprecatedConfig,
  deprecationWarnings,
  type Limits,
  type OtlpSettings,
} from '@livesearch-bridge/core';
import {
  allowedHostsFrom,
  allowedOriginsFrom,
  ConfigError,
  type Env,
  IGNORED_PREFIXES,
  identityFrom,
  int,
  limitsFrom,
  list,
  oneOf,
  otlpFrom,
  webhookHostsFrom,
} from '@livesearch-bridge/http-app';
import { PLAN_NAMES, PLAN_PRESETS, type PlanPreset } from './plan.ts';

export { ConfigError };

export const WORKER_ENV_KEYS = [
  'LB_MASTER_KEY',
  'LB_BOOTSTRAP_SECRET',
  'LB_PLAN',
  'LB_ALLOWED_HOSTS',
  'LB_ALLOWED_ORIGINS',
  'LB_AUDIT_RETENTION_DAYS',
  'LB_RATE_LIMITER',
  'LB_RATE_LIMIT_PER_MINUTE',
  'LB_CREDENTIAL_RATE_LIMIT_PER_MINUTE',
  'LB_CALL_BUDGET',
  'LB_WRITES_PER_HOUR',
  'LB_CONCURRENCY',
  'LB_CACHE',
  'LB_TASKS',
  'LB_APPS',
  'LB_CACHE_MAX_BYTES',
  'LB_LOG_LEVEL',
  'LB_LIMITS_DEFAULT_ROWS',
  'LB_LIMITS_MAX_ROWS',
  'LB_LIMITS_RESPONSE_BYTES',
  'LB_LIMITS_TIMEOUT_MS',
  // Telemetry (ADR-0023). LB_OTLP_HEADERS is a Worker secret.
  'LB_OTLP_ENDPOINT',
  'LB_OTLP_HEADERS',
  // Search quality monitors (ADR-0022).
  'LB_WEBHOOK_HOSTS',
  // Sign-in and the panel (ADR-0017). The client secrets are Worker secrets, like LB_MASTER_KEY; there are no `_FILE` forms.
  ...(IDENTITY_SETTING_NAMES as readonly string[]),
] as readonly string[];

/** 256 bits as base64url (43 characters): the bootstrap route compares before it throttles, so guesses are not rate limited. */
export const MIN_BOOTSTRAP_SECRET_LENGTH = 43;

export interface WorkerConfig {
  readonly plan: PlanPreset;
  /** Parsed master keys (the first seals). Never printed. */
  readonly masterKeys: readonly Uint8Array[];
  /** Set only while bootstrapping; mounts `POST /admin/v1/bootstrap`. */
  readonly bootstrapSecret: string | undefined;
  /** `Host` values accepted (lower case); `undefined`: any host the platform routes to the Worker. */
  readonly allowedHosts: readonly string[] | undefined;
  readonly allowedOrigins: readonly string[];
  readonly auditRetentionDays: number;
  readonly rateLimiter: 'binding' | 'durable-object';
  /** MCP requests per minute per device token; per user it is twice that (Durable Object limiter). */
  readonly rateLimitPerMinute: number;
  /** Upstream requests per minute per stored credential (Durable Object limiter). */
  readonly credentialRateLimitPerMinute: number;
  /** Per-call limits, never above the plan preset. */
  readonly limits: Limits;
  readonly concurrency: number;
  /** Writes claimed per hour over the whole deployment (ADR-0021). */
  readonly writesPerHour: number;
  readonly cache: boolean;
  /** `LB_TASKS` and `LB_APPS` (ADR-0025). */
  readonly tasks: boolean;
  readonly apps: boolean;
  /** Most estimated heap bytes of the response cache: the plan preset, or `LB_CACHE_MAX_BYTES` when lower. */
  readonly cacheMaxBytes: number;
  readonly logLevel: 'debug' | 'info' | 'warn' | 'error';
  /** Sign-in and the panel (ADR-0017); `undefined` when no provider and no token sign-in is configured. */
  readonly identity: IdentitySettings | undefined;
  /** `LB_WEBHOOK_HOSTS` (ADR-0022); empty: monitor webhooks are off. */
  readonly webhookHosts: readonly string[];
  /** Absent: telemetry is off (ADR-0023). */
  readonly otlp?: OtlpSettings | undefined;
  /** One line for each deprecated setting in use (names only); logged when the isolate has booted. */
  readonly deprecations: readonly string[];
}

function masterKeysFrom(env: Env): Uint8Array[] {
  const text = env['LB_MASTER_KEY'];
  if (text === undefined || text.trim() === '') {
    throw new ConfigError(
      'A master key is required: set the secret LB_MASTER_KEY (base64 of 32 random bytes; generate one with openssl rand -base64 32).',
    );
  }
  try {
    return parseMasterKeys(text);
  } catch (error) {
    // MasterKeyError messages name a position, never key material.
    throw new ConfigError(
      `LB_MASTER_KEY: ${error instanceof MasterKeyError ? error.message : 'the master key is not valid.'}`,
    );
  }
}

/**
 * Reads the settings of a Worker environment (bindings are objects and are not settings). Wrangler `vars` may be JSON
 * numbers and booleans as well as strings: those are written as text (`String()`). An array or an object is a mistake
 * that must not become "unset": it fails, naming the setting (never its value).
 */
export function settingsOf(env: object): Env {
  const out: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(env)) {
    if (!key.startsWith('LB_')) continue;
    if (value === undefined || value === null) out[key] = undefined;
    else if (typeof value === 'string') out[key] = value;
    else if (typeof value === 'number' || typeof value === 'boolean') out[key] = String(value);
    else throw new ConfigError(`${key} must be a string, a number or a boolean, not an array or an object.`);
  }
  return out;
}

export function loadWorkerConfig(env: Env, deprecated?: readonly DeprecatedConfig[]): WorkerConfig {
  const unknown = Object.keys(env).filter(
    (k) =>
      k.startsWith('LB_') && !WORKER_ENV_KEYS.includes(k) && !IGNORED_PREFIXES.some((p) => k.startsWith(p)),
  );
  if (unknown.length > 0) {
    throw new ConfigError(
      `Unknown setting${unknown.length === 1 ? '' : 's'} ${unknown.join(', ')} for the Worker. Valid: ${WORKER_ENV_KEYS.join(', ')}.`,
    );
  }
  const plan = PLAN_PRESETS[oneOf('LB_PLAN', env['LB_PLAN']?.trim().toLowerCase(), PLAN_NAMES, 'free')];

  const bootstrapSecret = env['LB_BOOTSTRAP_SECRET']?.trim();
  if (
    bootstrapSecret !== undefined &&
    bootstrapSecret !== '' &&
    bootstrapSecret.length < MIN_BOOTSTRAP_SECRET_LENGTH
  ) {
    throw new ConfigError(`LB_BOOTSTRAP_SECRET must be at least ${MIN_BOOTSTRAP_SECRET_LENGTH} characters.`);
  }

  // The plan preset is the ceiling: a value above it fails the boot instead of being clamped, so what is configured
  // is what runs. Unset means the preset itself (or core's own default where that is lower).
  const limits = limitsFrom(env);
  const requestTimeoutMs = int(
    'LB_LIMITS_TIMEOUT_MS',
    env['LB_LIMITS_TIMEOUT_MS'],
    Math.min(limits.requestTimeoutMs, plan.upstreamTimeoutMs),
    plan.upstreamTimeoutMs,
    1_000,
  );
  const callBudget = int('LB_CALL_BUDGET', env['LB_CALL_BUDGET'], plan.callBudget, plan.callBudget);

  const given = list(env['LB_ALLOWED_HOSTS']);
  const identity = identityFrom(env);
  // The panel's own host is always accepted, so setting LB_PUBLIC_URL is enough with a custom allow-list (as in
  // `serve`); unset, every host is accepted and nothing is added.
  const listed = given === undefined ? undefined : allowedHostsFrom('LB_ALLOWED_HOSTS', given);
  const publicHost = identity === undefined ? undefined : new URL(identity.publicUrl).host.toLowerCase();
  const allowedHosts =
    listed === undefined || publicHost === undefined || listed.includes(publicHost)
      ? listed
      : [...listed, publicHost];
  return {
    plan,
    masterKeys: masterKeysFrom(env),
    bootstrapSecret: bootstrapSecret === '' ? undefined : bootstrapSecret,
    allowedHosts,
    allowedOrigins: allowedOriginsFrom('LB_ALLOWED_ORIGINS', list(env['LB_ALLOWED_ORIGINS'])),
    auditRetentionDays: int('LB_AUDIT_RETENTION_DAYS', env['LB_AUDIT_RETENTION_DAYS'], 90, 3650),
    rateLimiter: oneOf(
      'LB_RATE_LIMITER',
      env['LB_RATE_LIMITER']?.trim().toLowerCase(),
      ['binding', 'durable-object'] as const,
      'binding',
    ),
    rateLimitPerMinute: int('LB_RATE_LIMIT_PER_MINUTE', env['LB_RATE_LIMIT_PER_MINUTE'], 120, 100_000),
    credentialRateLimitPerMinute: int(
      'LB_CREDENTIAL_RATE_LIMIT_PER_MINUTE',
      env['LB_CREDENTIAL_RATE_LIMIT_PER_MINUTE'],
      600,
      1_000_000,
    ),
    limits: { ...limits, requestTimeoutMs, callBudget },
    concurrency: int(
      'LB_CONCURRENCY',
      env['LB_CONCURRENCY'],
      Math.min(5, plan.concurrency),
      plan.concurrency,
    ),
    cacheMaxBytes: int(
      'LB_CACHE_MAX_BYTES',
      env['LB_CACHE_MAX_BYTES'],
      plan.cacheMaxBytes,
      plan.cacheMaxBytes,
      1_048_576,
    ),
    writesPerHour: int('LB_WRITES_PER_HOUR', env['LB_WRITES_PER_HOUR'], DEFAULT_WRITES_PER_HOUR, 1_000),
    cache: oneOf('LB_CACHE', env['LB_CACHE']?.trim().toLowerCase(), ['on', 'off'] as const, 'on') === 'on',
    tasks: oneOf('LB_TASKS', env['LB_TASKS']?.trim().toLowerCase(), ['on', 'off'] as const, 'on') === 'on',
    apps: oneOf('LB_APPS', env['LB_APPS']?.trim().toLowerCase(), ['on', 'off'] as const, 'on') === 'on',
    logLevel: oneOf('LB_LOG_LEVEL', env['LB_LOG_LEVEL'], ['debug', 'info', 'warn', 'error'] as const, 'info'),
    identity,
    otlp: otlpFrom(env),
    webhookHosts: webhookHostsFrom(env),
    deprecations: deprecationWarnings({ env }, deprecated),
  };
}
