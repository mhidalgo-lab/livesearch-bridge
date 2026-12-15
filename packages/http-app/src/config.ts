// SPDX-License-Identifier: Apache-2.0
// Pure configuration helpers shared by the Node host (`serve`, stdio) and the Worker host (ADR-0016): environment
// parsing with errors that name the setting and never a value. Web runtime: no Node imports.
import { DEFAULT_LIMITS, HARD_LIMITS, isLoopbackEndpoint, type Limits } from '@livesearch-bridge/core';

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

/** Names the live test suite reads; ignored here so one environment can hold both. */
/** Names used by the live suite and the repository scripts, never by the server. */
export const IGNORED_PREFIXES = ['LB_LIVE_', 'LB_DENYLIST'];
