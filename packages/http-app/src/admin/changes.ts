// SPDX-License-Identifier: Apache-2.0
// Who may see, approve and reject a proposed change (ADR-0021), and how one reads in the admin API. Everything here is
// decided from the access a person has at this moment: a change is visible only to people whose effective access to its
// workspace includes the writes group and its scope. Administrators are people like any other here.
import { type EffectiveAccess, resolveAccess, WRITES_GROUP } from '@livesearch-bridge/auth';
import {
  APPLY_COST,
  type ChangeRecord,
  changeTitle,
  diffRows,
  HARD_LIMITS,
  itemLabel,
  statusAt,
  type ToolDefinition,
  unchangedRows,
  visible,
} from '@livesearch-bridge/core';
import type {
  AccessRows,
  ChangeVisibility,
  Storage,
  UserRow,
  WorkspaceRow,
} from '@livesearch-bridge/storage';
import type { z } from 'zod';
import type * as S from './schemas.ts';

export interface AccessQuery {
  readonly tools: readonly ToolDefinition[];
  readonly hardCallBudget?: number | undefined;
}

/** The access of somebody who has the writes group in a workspace that writes; undefined for anybody else. */
export function writerAccess(
  rows: AccessRows | undefined,
  deps: AccessQuery,
  now: number,
): EffectiveAccess | undefined {
  const resolved = resolveAccess(rows, {
    now,
    tools: deps.tools,
    hardCallBudget: deps.hardCallBudget ?? HARD_LIMITS.callBudget,
  });
  if (!resolved.ok) return undefined;
  const { access } = resolved;
  return access.writesAvailable && access.groups.includes(WRITES_GROUP) ? access : undefined;
}

export const visibilityOf = (access: EffectiveAccess): ChangeVisibility[] =>
  access.scopes.map((s) => ({ workspaceId: access.workspace.id, scopeName: s.scope.name }));

export const canSee = (access: EffectiveAccess, change: ChangeRecord): boolean =>
  access.workspace.id === change.workspaceId && access.scopes.some((s) => s.scope.name === change.scopeName);

/** The change's scope still allows writes for this person, and one call of theirs can pay for applying it. */
function canApply(access: EffectiveAccess, change: ChangeRecord): boolean {
  const granted = access.scopes.find((s) => s.scope.name === change.scopeName);
  return (
    access.workspace.id === change.workspaceId &&
    granted !== undefined &&
    granted.scope.adminWrites === true &&
    granted.adminCredential?.kind === 'admin-key-pair' &&
    access.callBudget >= APPLY_COST
  );
}

export type BlockedReason = 'status' | 'expired' | 'second-person' | 'access';
export type ChangeView = z.infer<typeof S.changeView>;

function storeViewOf(access: EffectiveAccess, scopeName: string): string {
  const config = access.scopes.find((s) => s.scope.name === scopeName)?.scope.config;
  let parsed: { environment?: unknown; storeViewCode?: unknown } = {};
  try {
    parsed = JSON.parse(config ?? '{}') as typeof parsed;
  } catch {
    // A damaged configuration shows the defaults; the change cannot be applied anyway.
  }
  return `${String(parsed.environment ?? 'production')}, store view ${String(parsed.storeViewCode ?? 'default')}`;
}

/** Builds views for one viewer; users and requesters' access are read once per request. */
export function changeViews(storage: Storage, deps: AccessQuery, viewerId: string, now: number) {
  const users = new Map<string, Promise<UserRow | undefined>>();
  const user = (id: string): Promise<UserRow | undefined> => {
    let found = users.get(id);
    if (found === undefined) {
      found = storage.getUser(id);
      users.set(id, found);
    }
    return found;
  };
  const requesters = new Map<string, Promise<EffectiveAccess | undefined>>();
  const requesterAccess = (id: string, workspace: WorkspaceRow): Promise<EffectiveAccess | undefined> => {
    const key = `${workspace.id}/${id}`;
    let found = requesters.get(key);
    if (found === undefined) {
      found = storage.loadAccess(id, workspace.name).then((rows) => writerAccess(rows, deps, now));
      requesters.set(key, found);
    }
    return found;
  };

  /** Why this person cannot approve the change now; null when they can. */
  async function blockedReason(access: EffectiveAccess, change: ChangeRecord): Promise<BlockedReason | null> {
    const status = statusAt(change, now);
    if (status === 'expired') return 'expired';
    if (status !== 'pending') return 'status';
    const requester = await requesterAccess(change.requesterId, access.workspace);
    if (
      !canApply(access, change) ||
      requester === undefined ||
      !canApply(requester, change) ||
      !requester.toolNames.includes(change.tool)
    )
      return 'access';
    if (access.writePolicy === 'second-person' && change.requesterId === viewerId) return 'second-person';
    return null;
  }

  /** `access` is the viewer's, and `canSee(access, change)` holds. */
  async function view(access: EffectiveAccess, change: ChangeRecord): Promise<ChangeView> {
    const blocked = await blockedReason(access, change);
    const status = statusAt(change, now);
    const preview = change.preview;
    return {
      id: change.id,
      workspaceId: access.workspace.id,
      workspaceName: access.workspace.name,
      scopeName: change.scopeName,
      storeView: storeViewOf(access, change.scopeName),
      tool: change.tool,
      title: changeTitle(change),
      item: itemLabel(change),
      live: change.live,
      status,
      warnings: [...change.warnings],
      diff: diffRows(change).map((r) => ({ ...r })),
      unchanged: unchangedRows(change).map((r) => ({ ...r })),
      preview:
        preview === null
          ? null
          : {
              title: preview.title,
              columns: [...preview.columns],
              rows: preview.rows.map((row) =>
                Object.fromEntries(
                  Object.entries(row).map(([k, v]) => [k, typeof v === 'string' ? visible(v) : v]),
                ),
              ),
            },
      requesterId: change.requesterId,
      requesterName: (await user(change.requesterId))?.name ?? '(deleted user)',
      createdAt: change.createdAt,
      expiresAt: change.expiresAt,
      decidedByName: change.decidedBy === null ? null : ((await user(change.decidedBy))?.name ?? null),
      decidedAt: change.decidedAt,
      via: change.via,
      finishedAt: change.finishedAt,
      outcome: change.outcome,
      undoOf: change.undoOf,
      canApprove: blocked === null,
      canReject: status === 'pending',
      blockedReason: blocked,
    };
  }
  return { view, blockedReason };
}
