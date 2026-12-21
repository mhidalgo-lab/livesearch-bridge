// SPDX-License-Identifier: Apache-2.0
// The admin connection check (ADR-0020): one signed request for `__typename`, which every GraphQL service answers and
// which reads nothing. It tells a good key pair from a bad one without touching any store data. Hosts that check a
// stored credential (the team server's panel and API) use it; no tool does.
import type { ToolContext } from '../context.ts';
import { queryAdmin } from '../graphql/admin-client.ts';
import { type AdminDocument, defineDocument } from '../graphql/document.ts';
import type { StoreScope } from '../livesearch/scope.ts';

export const ADMIN_PROBE: AdminDocument<{ __typename: string }, Record<string, never>> = defineDocument<{
  __typename: string;
}>('query LbAdminProbe { __typename }', { api: 'admin' });

/** Sends the probe with the scope's admin credential. Resolves when the gateway accepted it; throws an `LbError`. */
export async function probeAdmin(ctx: ToolContext, scope: StoreScope): Promise<void> {
  await queryAdmin(ctx, scope, ADMIN_PROBE, {}, { cache: false });
}
