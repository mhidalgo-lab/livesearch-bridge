// SPDX-License-Identifier: Apache-2.0
// The live suite's own settings (LB_LIVE_*): a sandbox data space the person running the suite may read. They are
// separate from the server's LB_* settings so a developer's server configuration never leaks into a live run.
import { type ApiKind, type EnvironmentType, Secret, type StoreScope } from '../packages/core/src/index.ts';

export interface LiveSettings {
  readonly scope: StoreScope;
  /** A SKU expected to be searchable in the scope, when the runner names one. */
  readonly knownSku: string | undefined;
}

export function liveSettings(
  env: Readonly<Record<string, string | undefined>> = process.env,
): LiveSettings | undefined {
  const environmentId = env['LB_LIVE_ENVIRONMENT_ID'];
  const apiKey = env['LB_LIVE_API_KEY'];
  if (!environmentId || !apiKey) return undefined;
  return {
    scope: {
      name: 'live',
      environmentId,
      environment: (env['LB_LIVE_ENVIRONMENT'] || 'sandbox') as EnvironmentType,
      api: (env['LB_LIVE_API'] || 'catalog-service') as ApiKind,
      websiteCode: env['LB_LIVE_WEBSITE_CODE'] || 'base',
      storeCode: env['LB_LIVE_STORE_CODE'] || 'main_website_store',
      storeViewCode: env['LB_LIVE_STORE_VIEW_CODE'] || 'default',
      customerGroup: env['LB_LIVE_CUSTOMER_GROUP'] || '0',
      apiKey: new Secret(apiKey),
      credentialId: 'scope:live',
    },
    knownSku: env['LB_LIVE_SKU'],
  };
}
