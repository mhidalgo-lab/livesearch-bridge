// SPDX-License-Identifier: Apache-2.0
// What a stored monitor means, shared by the admin API, the runner and the tools: intervals, the saved check, and
// whether its workspace and scope allow running it now.

import { buildScopes, type KeyRing, open, ScopeBuildError, SealError, seal } from '@livesearch-bridge/auth';
import {
  type CheckQuery,
  type CommerceScope,
  type MonitorInterval,
  type ScopeSet,
  savedCheckSchema,
} from '@livesearch-bridge/core';
import type { MonitorIntervalMinutes, MonitorRow, Storage, WorkspaceRow } from '@livesearch-bridge/storage';
import { DEFAULT_RULES, EMPTY_STATE, type MonitorRules, type MonitorState, rulesSchema } from './rules.ts';

export const MAX_MONITORS_PER_WORKSPACE = 20;
export const MAX_MONITORS = 100;
/** Runs kept per monitor; older ones go when a new one is stored, and all follow the audit retention. */
export const KEEP_RUNS = 200;
export const MINUTE_MS = 60_000;

/** The tool a monitor runs: the workspace must offer its group and name. */
const CHECK_TOOL = { name: 'check_search_queries', group: 'search' } as const;

export const INTERVALS: Readonly<Record<MonitorInterval, MonitorIntervalMinutes>> = Object.freeze({
  '1h': 60,
  '6h': 360,
  '12h': 720,
  '24h': 1440,
  '7d': 10080,
});

export const intervalName = (minutes: number): MonitorInterval =>
  (Object.entries(INTERVALS).find(([, m]) => m === minutes)?.[0] ?? '24h') as MonitorInterval;

export interface SavedCheck {
  readonly queries: CheckQuery[];
  readonly customer_group?: string | undefined;
}

function json(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** The stored check; undefined when the row is damaged or from a build with other rules. */
export function savedCheckOf(row: Pick<MonitorRow, 'input'>): SavedCheck | undefined {
  const parsed = savedCheckSchema.safeParse(json(row.input));
  return parsed.success ? parsed.data : undefined;
}

export function rulesOf(row: Pick<MonitorRow, 'rules'>): MonitorRules {
  const parsed = rulesSchema.safeParse(json(row.rules));
  return parsed.success ? parsed.data : DEFAULT_RULES;
}

export function stateOf(row: Pick<MonitorRow, 'state'>): MonitorState {
  const value = json(row.state) as MonitorState | undefined;
  return Array.isArray(value?.queries) ? value : EMPTY_STATE;
}

/** Upstream requests one run needs: one per query, and one for the category tree. */
export const requestsNeeded = (check: SavedCheck): number =>
  check.queries.length + (check.queries.some((q) => q.category_path !== undefined) ? 1 : 0);

/** The next slot after `now`, keeping the phase of `slot`: missed slots are skipped, never run in a burst. */
export function nextSlot(slot: number, intervalMinutes: number, now: number): number {
  if (slot > now) return slot;
  const every = intervalMinutes * MINUTE_MS;
  return slot + (Math.floor((now - slot) / every) + 1) * every;
}

export type PauseReason =
  | 'workspace-disabled'
  | 'pass-through'
  | 'tool-not-allowed'
  | 'scope-removed'
  | 'scope-unusable'
  | 'definition-invalid';

export const PAUSE_TEXT: Readonly<Record<PauseReason, string>> = Object.freeze({
  'workspace-disabled': 'The workspace is disabled.',
  'pass-through': 'A pass-through workspace has no monitors.',
  'tool-not-allowed': 'The workspace no longer offers check_search_queries (its group or tool list).',
  'scope-removed': 'The scope is no longer part of the workspace.',
  'scope-unusable': 'The scope cannot run a query check: it needs a stored key that opens.',
  'definition-invalid': 'The saved queries are not valid for this version. Set them again.',
});

export type Target =
  | { readonly ok: true; readonly scopes: ScopeSet; readonly scope: CommerceScope }
  | { readonly ok: false; readonly reason: PauseReason };

type TargetStorage = Pick<Storage, 'workspaceScopeIds' | 'getScope' | 'getCredential'>;

/** Whether this workspace and scope may run a check now, and the scope to run it in. Never calls Live Search. */
export async function monitorTarget(
  storage: TargetStorage,
  ring: KeyRing,
  workspace: WorkspaceRow,
  scopeId: string,
): Promise<Target> {
  const no = (reason: PauseReason): Target => ({ ok: false, reason });
  if (workspace.disabledAt !== null) return no('workspace-disabled');
  if (workspace.mode !== 'stored') return no('pass-through');
  if (
    !workspace.groups.includes(CHECK_TOOL.group) ||
    (workspace.tools !== null && !workspace.tools.includes(CHECK_TOOL.name))
  )
    return no('tool-not-allowed');
  if (!(await storage.workspaceScopeIds(workspace.id)).includes(scopeId)) return no('scope-removed');
  const scope = await storage.getScope(scopeId);
  if (scope === undefined) return no('scope-removed');
  const credential =
    scope.credentialId === null ? undefined : await storage.getCredential(scope.credentialId);
  if (credential === undefined || credential.kind !== 'storefront-key') return no('scope-unusable');
  try {
    const scopes = await buildScopes(
      { mode: 'stored', scopes: [{ scope, credential }], personalScopes: [], defaultScope: scope.name },
      ring,
    );
    const built = scopes.get(scope.name);
    if (built.api === 'optimizer') return no('scope-unusable');
    return { ok: true, scopes, scope: built };
  } catch (error) {
    if (error instanceof ScopeBuildError || error instanceof SealError) return no('scope-unusable');
    throw error;
  }
}

/** The seal kind of a monitor's webhook; the record id is the monitor id (key rotation re-seals it). */
export const WEBHOOK_SEAL_KIND = 'monitor-webhook';

export interface WebhookSecret {
  readonly url: string;
  readonly secret: string;
}

export const sealWebhook = (ring: KeyRing, monitorId: string, hook: WebhookSecret): Promise<string> =>
  seal(ring, WEBHOOK_SEAL_KIND, monitorId, JSON.stringify(hook));

export async function openWebhook(ring: KeyRing, monitorId: string, sealed: string): Promise<WebhookSecret> {
  return JSON.parse((await open(ring, WEBHOOK_SEAL_KIND, monitorId, sealed)).reveal()) as WebhookSecret;
}
