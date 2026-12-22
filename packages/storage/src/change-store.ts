// SPDX-License-Identifier: Apache-2.0
// Core's `ChangeStore` (ADR-0021) over a `Storage`, for the team server and for stdio. The audit rows it writes hold
// our own action name with the tool name, the change id as target and the scope name; never an item's text or a value.
// Actions (`action: 'admin'`): `change.approve.{tool}` with the claim, `change.apply.{tool}` when it finishes (outcome
// `ok` or an `LB_*` code) and `change.reject.{tool}`. Proposing writes none: the tool call has its own row.
import type { ChangeRecord, ChangeStore } from '@livesearch-bridge/core';
import type { NewAuditRow, Storage } from './types.ts';

/** Who is acting, for the audit rows: the requester over MCP, the approver on the page. */
export type ChangeAuditContext = Pick<
  NewAuditRow,
  'requestId' | 'userId' | 'tokenId' | 'connectionId' | 'sessionId'
>;

export function changeStore(
  storage: Storage,
  audit: (change: ChangeRecord) => ChangeAuditContext,
): ChangeStore {
  const row = (change: ChangeRecord, step: string, at: number, outcome: string): NewAuditRow => ({
    ...audit(change),
    at,
    workspaceId: change.workspaceId,
    scopes: [change.scopeName],
    action: 'admin',
    name: `change.${step}.${change.tool}`,
    target: change.id,
    argNames: [],
    upstreamRequests: 0,
    durationMs: 0,
    outcome,
    keyFingerprint: null,
  });
  return {
    create: (change, maxPending) => storage.createChange(change, maxPending),
    get: (id) => storage.getChange(id),
    list: (query) => storage.listChanges(query),
    async claim(input) {
      const change = await storage.getChange(input.id);
      if (change === undefined) return 'not_pending';
      return storage.claimChange(input, row(change, 'approve', input.now, 'ok'));
    },
    async finish(input) {
      const change = await storage.getChange(input.id);
      if (change !== undefined)
        await storage.finishChange(input, row(change, 'apply', input.now, input.outcome));
    },
    async reject(input) {
      const change = await storage.getChange(input.id);
      return change !== undefined && storage.rejectChange(input, row(change, 'reject', input.now, 'ok'));
    },
  };
}
