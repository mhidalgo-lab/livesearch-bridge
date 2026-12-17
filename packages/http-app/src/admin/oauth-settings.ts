// SPDX-License-Identifier: Apache-2.0
// The owner's switch for dynamic client registration (ADR-0019): one row of `settings`, `on` or `off`, default off.
import type { Storage } from '@livesearch-bridge/storage';

/** The `settings` key of the DCR switch. */
export const OAUTH_DCR_SETTING = 'oauth.dcr';

/** Whether dynamic client registration is open. Anything but `on` (missing, unknown) is closed. */
export async function dcrEnabled(storage: Pick<Storage, 'getSetting'>): Promise<boolean> {
  return (await storage.getSetting(OAUTH_DCR_SETTING)) === 'on';
}
