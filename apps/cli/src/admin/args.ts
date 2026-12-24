// SPDX-License-Identifier: Apache-2.0
import { parseArgs } from 'node:util';

/** Raised for a command line that cannot be run (exit code 2). */
export class UsageError extends Error {
  override readonly name = 'UsageError';
}

const STRING_FLAGS = [
  'server',
  'as',
  'name',
  'email',
  'role',
  'days',
  'scope',
  'scopes',
  'file',
  'credential',
  'api',
  'environment',
  'environment-id',
  'website-code',
  'store-code',
  'store-view-code',
  'customer-group',
  'region',
  'tenant-id',
  'view-id',
  'price-book-id',
  'storefront-url',
  'mode',
  'groups',
  'tools',
  'call-budget',
  'daily-quota',
  'default-scope',
  'workspace',
  'user',
  'action',
  'since',
  'until',
  'limit',
  'before-id',
  'older-than-days',
  'batch-size',
  'reset',
  'out',
  'key-file',
  'url',
  'bundle',
  'bootstrap-secret-file',
  'minutes',
  'write-policy',
  'admin-writes',
  'format',
  'in',
  'passphrase-file',
  'passphrase-env',
  'every',
  'count-change',
] as const;
const BOOLEAN_FLAGS = [
  'json',
  'key-stdin',
  'disable',
  'enable',
  'no-credential',
  'local',
  'help',
  'replace',
  'with-keys',
  'with-admin-keys',
  'webhook-url-stdin',
  'no-webhook',
  'reset-baseline',
] as const;
/** Flags every admin command takes. */
export const ALWAYS = ['json', 'server', 'as', 'help'];

/** Flags that look like a secret. A secret on the command line lands in shell history and the process list. */
const SECRET_FLAG =
  /^--(key|token|api-?key|password|passwd|passphrase|secret|master-?key|admin-?token)(=|$)/i;

export function refuseSecretFlags(argv: readonly string[]): void {
  for (const arg of argv) {
    if (arg === '--') break;
    if (SECRET_FLAG.test(arg)) {
      throw new UsageError(
        'A secret is never taken from the command line (it would stay in shell history and in the process list). Pipe a storefront key and pass --key-stdin, or run the command in a terminal to be asked. The admin token is read from LB_ADMIN_TOKEN.',
      );
    }
  }
}

export interface Parsed {
  readonly positionals: readonly string[];
  readonly flags: Readonly<Record<string, string | boolean | undefined>>;
}

export function parseAll(argv: readonly string[]): Parsed {
  refuseSecretFlags(argv);
  const options: Record<string, { type: 'string' | 'boolean' }> = {};
  for (const f of STRING_FLAGS) options[f] = { type: 'string' };
  for (const f of BOOLEAN_FLAGS) options[f] = { type: 'boolean' };
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({ args: [...argv], options, allowPositionals: true, strict: true });
  } catch (error) {
    const message = error instanceof Error ? error.message.split('. ')[0] : 'bad arguments';
    throw new UsageError(`${message}. Run: livesearch-bridge admin --help`);
  }
  return {
    positionals: parsed.positionals,
    flags: parsed.values as Record<string, string | boolean | undefined>,
  };
}

/** Refuses a flag the command does not take (the global flags are always fine). */
export function checkFlags(p: Parsed, allowed: readonly string[]): void {
  const ok = new Set([...ALWAYS, ...allowed]);
  for (const name of Object.keys(p.flags)) {
    if (!ok.has(name)) throw new UsageError(`--${name} does not apply to this command.`);
  }
}

export const str = (p: Parsed, name: string): string | undefined => {
  const v = p.flags[name];
  return typeof v === 'string' ? v : undefined;
};
export const bool = (p: Parsed, name: string): boolean => p.flags[name] === true;

export function intFlag(p: Parsed, name: string, min: number, max: number): number | undefined {
  const v = str(p, name);
  if (v === undefined) return undefined;
  if (!/^\d{1,9}$/.test(v) || Number(v) < min || Number(v) > max) {
    throw new UsageError(`--${name} must be a whole number from ${min} to ${max}.`);
  }
  return Number(v);
}

export function listFlag(p: Parsed, name: string): string[] | undefined {
  const v = str(p, name);
  if (v === undefined) return undefined;
  return v
    .split(',')
    .map((x) => x.trim())
    .filter((x) => x !== '');
}

export function oneArg(p: Parsed, what: string): string {
  if (p.positionals.length !== 1) throw new UsageError(`Give exactly one ${what}.`);
  return p.positionals[0] as string;
}
