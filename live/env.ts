// SPDX-License-Identifier: Apache-2.0
// The live suite's own settings (LB_LIVE_*): a sandbox data space the person running the suite may read. They are
// separate from the server's LB_* settings so a developer's server configuration never leaks into a live run.
import { readFileSync } from 'node:fs';
import {
  type AdminCredential,
  type CommerceScope,
  ENVIRONMENT_TYPES,
  FIXED_API_KINDS,
  Secret,
} from '../packages/core/src/index.ts';

/** A trimmed setting, or undefined when unset or blank (CI passes unset variables as empty strings). */
function setting(env: Readonly<Record<string, string | undefined>>, name: string): string | undefined {
  const value = env[name]?.trim();
  return value ? value : undefined;
}

function oneOf<T extends string>(
  name: string,
  value: string | undefined,
  allowed: readonly T[],
  fallback: T,
): T {
  if (value === undefined) return fallback;
  const v = value.toLowerCase();
  if (!(allowed as readonly string[]).includes(v)) {
    throw new Error(`${name} must be one of ${allowed.join(', ')} (got "${value}").`);
  }
  return v as T;
}

export interface LiveSettings {
  readonly scope: CommerceScope;
  /** A SKU expected to be searchable in the scope, when the runner names one. */
  readonly knownSku: string | undefined;
}

export function liveSettings(
  env: Readonly<Record<string, string | undefined>> = process.env,
): LiveSettings | undefined {
  const environmentId = setting(env, 'LB_LIVE_ENVIRONMENT_ID');
  const apiKey = setting(env, 'LB_LIVE_API_KEY');
  if (!environmentId || !apiKey) return undefined;
  return {
    scope: {
      name: 'live',
      environmentId,
      environment: oneOf(
        'LB_LIVE_ENVIRONMENT',
        setting(env, 'LB_LIVE_ENVIRONMENT'),
        ENVIRONMENT_TYPES,
        'sandbox',
      ),
      api: oneOf('LB_LIVE_API', setting(env, 'LB_LIVE_API'), FIXED_API_KINDS, 'catalog-service'),
      websiteCode: setting(env, 'LB_LIVE_WEBSITE_CODE') ?? 'base',
      storeCode: setting(env, 'LB_LIVE_STORE_CODE') ?? 'main_website_store',
      storeViewCode: setting(env, 'LB_LIVE_STORE_VIEW_CODE') ?? 'default',
      customerGroup: setting(env, 'LB_LIVE_CUSTOMER_GROUP') ?? '0',
      apiKey: new Secret(apiKey),
      credentialId: 'scope:live',
    },
    knownSku: setting(env, 'LB_LIVE_SKU'),
  };
}

/** The admin key pair for reads (LB_LIVE_ADMIN_*), or undefined when unset. `writes` is never set here. */
export function liveAdmin(
  env: Readonly<Record<string, string | undefined>> = process.env,
): AdminCredential | undefined {
  const key = setting(env, 'LB_LIVE_ADMIN_API_KEY');
  const file = setting(env, 'LB_LIVE_ADMIN_PRIVATE_KEY_FILE');
  if (!key || !file) return undefined;
  return {
    apiKey: new Secret(key),
    privateKey: new Secret(readFileSync(file, 'utf8')),
    gateway: oneOf(
      'LB_LIVE_ADMIN_GATEWAY',
      setting(env, 'LB_LIVE_ADMIN_GATEWAY'),
      ENVIRONMENT_TYPES,
      'production',
    ),
  };
}
