// SPDX-License-Identifier: Apache-2.0
// The one place a mutation leaves this server (ADR-0021). It needs a ticket, and only a successful claim of an approved
// change makes one (`writes/apply.ts`): a tool, a plan or a read client cannot send a mutation by mistake. One attempt,
// never a retry: whether a write that timed out arrived is found out by reading, not by sending it again.
import type { ToolContext } from '../context.ts';
import { ErrorCode, LbError } from '../errors.ts';
import { type AdminScope, requireWriteScope } from '../livesearch/scope.ts';
import { adminTransport } from './admin-client.ts';
import { runQuery } from './client.ts';
import { type AdminDocument, isDefinedMutation, type MutationDocument } from './document.ts';

export interface WriteTicket {
  readonly changeId: string;
}

const live = new WeakSet<WriteTicket>();
const sent = new WeakSet<WriteTicket>();

/** False when the mutation was refused here (budget, quota, rate limit, a check) before a request left. */
export const wasSent = (ticket: WriteTicket): boolean => sent.has(ticket);

/** Called by the write pipeline after a claim. Not exported from the package. */
export function issueTicket(changeId: string): WriteTicket {
  const ticket = Object.freeze({ changeId });
  live.add(ticket);
  return ticket;
}

export async function mutateAdmin<TVars extends Record<string, unknown>>(
  ctx: ToolContext,
  scope: AdminScope,
  document: MutationDocument<TVars>,
  variables: TVars,
  ticket: WriteTicket,
): Promise<void> {
  requireWriteScope(scope, `Document ${document.name}`);
  if (!isDefinedMutation(document) || !live.delete(ticket))
    throw new LbError(ErrorCode.Internal, `Document ${document.name} was refused: no approved change.`);
  const watched: ToolContext = {
    ...ctx,
    services: {
      ...ctx.services,
      fetch: (url, init) => {
        sent.add(ticket);
        return ctx.services.fetch(url, init);
      },
    },
  };
  const result = await runQuery<Record<string, unknown>, TVars>(
    watched,
    adminTransport(ctx, scope),
    document as unknown as AdminDocument<Record<string, unknown>, TVars>,
    variables,
    { cache: false, maxAttempts: 1 },
  );
  if (result.warnings.length > 0)
    throw new LbError(ErrorCode.UpstreamError, 'The admin API answered the write with an error.', {
      details: { errors: result.warnings.slice(0, 5) },
    });
}
