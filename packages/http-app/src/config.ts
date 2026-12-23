// SPDX-License-Identifier: Apache-2.0
// Pure configuration helpers shared by the Node host (`serve`, stdio) and the Worker host (ADR-0016): environment
// parsing with errors that name the setting and never a value. Web runtime: no Node imports.
import {
  IdentityConfigError,
  type IdentityConfigOptions,
  type IdentitySettings,
  identitySettingsFromEnv,
} from '@livesearch-bridge/auth';
import {
  DEFAULT_LIMITS,
  HARD_LIMITS,
  isLoopbackEndpoint,
  type Limits,
  OtlpSettingError,
  type OtlpSettings,
  otlpSettingsFrom,
} from '@livesearch-bridge/core';

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

export type Env = Readonly<Record<string, string | undefined>>;

export function list(value: string | undefined): string[] | undefined {
  if (value === undefined || value.trim() === '') return undefined;
  return value
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

export function int(name: string, value: string | undefined, def: number, max: number, min = 1): number {
  if (value === undefined || value.trim() === '') return def;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max)
    throw new ConfigError(`${name} must be an integer from ${min} to ${max}.`);
  return n;
}

export function oneOf<T extends string>(
  name: string,
  value: string | undefined,
  allowed: readonly T[],
  def: T,
): T {
  if (value === undefined || value.trim() === '') return def;
  if (!(allowed as readonly string[]).includes(value))
    throw new ConfigError(`${name} must be one of ${allowed.join(', ')}.`);
  return value as T;
}

export function limitsFrom(env: Env, fileBudget?: number): Limits {
  return {
    ...DEFAULT_LIMITS,
    defaultRows: int(
      'LB_LIMITS_DEFAULT_ROWS',
      env['LB_LIMITS_DEFAULT_ROWS'],
      DEFAULT_LIMITS.defaultRows,
      HARD_LIMITS.defaultRows,
    ),
    maxRows: int(
      'LB_LIMITS_MAX_ROWS',
      env['LB_LIMITS_MAX_ROWS'],
      DEFAULT_LIMITS.maxRows,
      HARD_LIMITS.maxRows,
    ),
    maxResponseBytes: int(
      'LB_LIMITS_RESPONSE_BYTES',
      env['LB_LIMITS_RESPONSE_BYTES'],
      DEFAULT_LIMITS.maxResponseBytes,
      HARD_LIMITS.maxResponseBytes,
      65_536,
    ),
    requestTimeoutMs: int(
      'LB_LIMITS_TIMEOUT_MS',
      env['LB_LIMITS_TIMEOUT_MS'],
      DEFAULT_LIMITS.requestTimeoutMs,
      HARD_LIMITS.requestTimeoutMs,
      1_000,
    ),
    callBudget: int(
      'LB_CALL_BUDGET',
      env['LB_CALL_BUDGET'],
      fileBudget ?? DEFAULT_LIMITS.callBudget,
      HARD_LIMITS.callBudget,
    ),
  };
}

export function endpointOverrideFrom(env: Env): string | undefined {
  const v = env['LB_TEST_ENDPOINT'];
  if (v === undefined || v === '') return undefined;
  if (!isLoopbackEndpoint(v)) {
    throw new ConfigError(
      'LB_TEST_ENDPOINT is for local testing only and must point at a loopback address (127.0.0.1, localhost or [::1]).',
    );
  }
  return v;
}

/** The telemetry settings (ADR-0023), or `undefined` when telemetry is off. */
export function otlpFrom(env: Env): OtlpSettings | undefined {
  try {
    return otlpSettingsFrom(env);
  } catch (error) {
    if (error instanceof OtlpSettingError) throw new ConfigError(error.message);
    throw error;
  }
}

/** Names the live test suite reads; ignored here so one environment can hold both. */
/** Names used by the live suite and the repository scripts, never by the server. */
export const IGNORED_PREFIXES = ['LB_LIVE_', 'LB_DENYLIST'];

const ALLOWED_HOST_RE = /^(\[[0-9a-f:]+\]|[a-z0-9.-]+)(:[0-9]{1,5})?$/;

/** Validated, lower-cased, de-duplicated `Host` values from the setting `name`. */
export function allowedHostsFrom(name: string, given: readonly string[]): string[] {
  const hosts = given.map((h) => h.toLowerCase());
  for (const h of hosts) {
    if (!ALLOWED_HOST_RE.test(h) || h.length > 255) {
      throw new ConfigError(
        `${name} entries must be host names or addresses, with the port when it is not the default (no wildcards, schemes or paths).`,
      );
    }
  }
  return [...new Set(hosts)];
}

/** Validated, de-duplicated origins (`https://app.example`) from the setting `name`; none when unset. */
export function allowedOriginsFrom(name: string, given: readonly string[] | undefined): string[] {
  const origins = given ?? [];
  for (const o of origins) {
    let ok = false;
    try {
      const url = new URL(o);
      ok = (url.protocol === 'https:' || url.protocol === 'http:') && url.origin === o;
    } catch {
      ok = false;
    }
    if (!ok) {
      throw new ConfigError(
        `${name} entries must be origins such as https://app.example (scheme, host and optional port; no path, no trailing slash).`,
      );
    }
  }
  return [...new Set(origins)];
}

/**
 * The panel and sign-in settings of ADR-0017 (`LB_PUBLIC_URL`, providers, allowlist, token sign-in, session timeouts)
 * from an environment, or `undefined` when the panel is off. A provider configured in part, an allowlist without a
 * provider and auto-provisioning without an allowlist throw a `ConfigError` that names the setting.
 */
export function identityFrom(env: Env, options: IdentityConfigOptions = {}): IdentitySettings | undefined {
  try {
    return identitySettingsFromEnv(env, options) ?? undefined;
  } catch (error) {
    if (error instanceof IdentityConfigError) throw new ConfigError(error.message);
    throw error;
  }
}
