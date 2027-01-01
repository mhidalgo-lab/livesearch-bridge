// SPDX-License-Identifier: Apache-2.0
// `/admin/v1/monitors` (ADR-0022): owners and administrators, the people who manage workspaces. A monitor is bound to a
// stored workspace and one of its scopes; a member's personal scope and a pass-through workspace never have one.
// Responses never contain a webhook URL or secret, except the new secret once, when it is made.
import type { KeyRing } from '@livesearch-bridge/auth';
import { HARD_LIMITS } from '@livesearch-bridge/core';
import type { MonitorPatch, MonitorRow, Storage, WorkspaceRow } from '@livesearch-bridge/storage';
import { StorageConflictError } from '@livesearch-bridge/storage';
import type { z } from 'zod';
import {
  INTERVALS,
  intervalName,
  MAX_MONITORS,
  MAX_MONITORS_PER_WORKSPACE,
  monitorTarget,
  openWebhook,
  PAUSE_TEXT,
  type PauseReason,
  requestsNeeded,
  rulesOf,
  type SavedCheck,
  savedCheckOf,
  sealWebhook,
  stateOf,
} from '../monitors/definition.ts';
import { monitorInfo, monitorRunInfo } from '../monitors/host.ts';
import { DEFAULT_RULES, EMPTY_STATE } from '../monitors/rules.ts';
import { checkWebhookUrl, type Delivery, URL_PROBLEM_TEXT } from '../monitors/webhook.ts';
import { conflict, fromZod, invalid, notFound } from './errors.ts';
import * as M from './monitor-schemas.ts';
import type { AdminDeps, RouteBuilder } from './routes.ts';
import { idParams } from './schemas.ts';

type View = z.infer<typeof M.monitorView>;

const EMPTY_STATE_JSON = JSON.stringify(EMPTY_STATE);

function view(row: MonitorRow, workspaceName: string): View {
  const info = monitorInfo(row);
  const check = savedCheckOf(row);
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    workspaceName,
    scope: row.scopeName,
    name: row.name,
    interval: intervalName(row.intervalMinutes),
    queries: [...(check?.queries ?? [])],
    customerGroup: check?.customer_group ?? null,
    rules: { ...rulesOf(row) },
    enabled: row.enabled,
    pausedReason: row.pausedReason,
    pausedText: row.pausedReason === null ? null : (PAUSE_TEXT[row.pausedReason as PauseReason] ?? null),
    webhookHost: row.webhookHost,
    lastStatus: row.lastStatus,
    lastRunAt: row.lastRunAt,
    nextRunAt: info.nextRunAt,
    missedRuns: info.missedRuns,
    regressions: info.regressions.map((f) => ({ ...f })),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function savedFrom(queries: unknown, customerGroup: string | null | undefined): SavedCheck {
  const parsed = M.savedCheck.safeParse({
    queries,
    ...(customerGroup == null ? {} : { customer_group: customerGroup }),
  });
  if (!parsed.success) throw fromZod(parsed.error, 'body');
  return parsed.data;
}

export function monitorRoutes<R>(
  deps: AdminDeps,
  /** The route table's own helpers (routes.ts). */
  { route, requireAdmin }: RouteBuilder<R>,
): R[] {
  const hosts = deps.monitors?.webhookHosts ?? [];
  const ring: KeyRing = deps.ring;

  const newSecret = (): string =>
    `whsec_${btoa(String.fromCharCode(...deps.random.bytes(32)))
      .replaceAll('+', '-')
      .replaceAll('/', '_')
      .replaceAll('=', '')}`;
  const webhookUrl = (url: string): URL => {
    const checked = checkWebhookUrl(url, hosts);
    if (!checked.ok) throw invalid(URL_PROBLEM_TEXT[checked.problem]);
    return checked.url;
  };

  async function load(st: Storage, id: string): Promise<{ row: MonitorRow; workspace: WorkspaceRow }> {
    const row = await st.monitors.get(id);
    if (row === undefined) throw notFound('monitor');
    const workspace = await st.getWorkspace(row.workspaceId);
    if (workspace === undefined) throw notFound('monitor');
    return { row, workspace };
  }

  /** The scope may run this check now, and one run of the workspace can pay for it. */
  async function runnable(st: Storage, workspace: WorkspaceRow, scopeId: string, check: SavedCheck) {
    const target = await monitorTarget(st, ring, workspace, scopeId);
    if (!target.ok) throw invalid(PAUSE_TEXT[target.reason]);
    const budget = Math.min(workspace.callBudget, deps.hardCallBudget ?? HARD_LIMITS.callBudget);
    const needed = requestsNeeded(check);
    if (needed > budget) {
      throw invalid(
        `One run needs ${needed} upstream requests (one per query, one more for category paths) and a call of this workspace may make ${budget}. Use fewer queries or raise the call budget.`,
      );
    }
  }

  const named = async <T>(write: () => Promise<T>): Promise<T> => {
    try {
      return await write();
    } catch (error) {
      if (error instanceof StorageConflictError)
        throw conflict('A monitor of this workspace already has this name.');
      throw error;
    }
  };

  const sessionNeedsRecent = (body: { webhookUrl?: string | null | undefined }): boolean =>
    typeof body.webhookUrl === 'string';

  return [
    route({
      method: 'get',
      path: '/monitors',
      id: 'listMonitors',
      summary: 'List search quality monitors',
      access: 'owner or admin',
      status: 200,
      query: M.monitorQuery,
      response: M.monitorList,
      async handle({ principal, query, storage: st }) {
        requireAdmin(principal);
        const rows = await st.monitors.list(query.workspaceId);
        const names = new Map((await st.listWorkspaces()).map((w) => [w.id, w.name]));
        return {
          items: rows.map((r) => view(r, names.get(r.workspaceId) ?? '')),
          webhookHosts: [...hosts],
        };
      },
    }),
    route({
      method: 'post',
      path: '/monitors',
      id: 'createMonitor',
      summary: 'Create a monitor',
      description:
        'A monitor runs `check_search_queries` in a scope of a stored workspace on a schedule. The first run is due at once. With `webhookUrl`, the answer holds the signing secret, shown this once.',
      access: 'owner or admin',
      reauth: 'conditional',
      recentAuth: sessionNeedsRecent,
      status: 201,
      body: M.monitorCreate,
      response: M.monitorSaved,
      async handle({ principal, body, now, audited, storage: st }) {
        requireAdmin(principal);
        const workspace = await st.getWorkspace(body.workspaceId);
        if (workspace === undefined) throw notFound('workspace');
        const scope = await st.getScopeByName(body.scope);
        if (scope === undefined) throw notFound('scope');
        const check = savedFrom(body.queries, body.customerGroup);
        await runnable(st, workspace, scope.id, check);
        const id = crypto.randomUUID();
        const url = body.webhookUrl === undefined ? undefined : webhookUrl(body.webhookUrl);
        const secret = url === undefined ? null : newSecret();
        const row: MonitorRow = {
          id,
          workspaceId: workspace.id,
          scopeId: scope.id,
          scopeName: scope.name,
          name: body.name,
          intervalMinutes: INTERVALS[body.interval],
          input: JSON.stringify(check),
          rules: JSON.stringify(body.rules ?? DEFAULT_RULES),
          enabled: body.enabled,
          pausedReason: null,
          webhookHost: url?.hostname ?? null,
          sealed:
            url === undefined
              ? null
              : await sealWebhook(ring, id, { url: url.href, secret: secret as string }),
          revision: 1,
          inputRevision: 1,
          state: EMPTY_STATE_JSON,
          lastStatus: null,
          lastRunAt: null,
          nextRunAt: now,
          createdBy: principal.user.id,
          createdAt: now,
          updatedAt: now,
        };
        const outcome = await named(() =>
          st.monitors.create(row, audited('monitor.create', id, { workspaceId: workspace.id }).audit, {
            perWorkspace: MAX_MONITORS_PER_WORKSPACE,
            total: MAX_MONITORS,
          }),
        );
        if (outcome === 'limit') {
          throw conflict(
            `A workspace holds at most ${MAX_MONITORS_PER_WORKSPACE} monitors and the server ${MAX_MONITORS}.`,
          );
        }
        return { monitor: view(row, workspace.name), webhookSecret: secret };
      },
    }),
    route({
      method: 'get',
      path: '/monitors/:id',
      id: 'getMonitor',
      summary: 'Read a monitor',
      access: 'owner or admin',
      status: 200,
      params: idParams,
      response: M.monitorView,
      async handle({ principal, params, storage: st }) {
        requireAdmin(principal);
        const { row, workspace } = await load(st, params.id);
        return view(row, workspace.name);
      },
    }),
    route({
      method: 'patch',
      path: '/monitors/:id',
      id: 'updateMonitor',
      summary: 'Change, enable or disable a monitor',
      description:
        'Changing the scope, the queries, the customer group or the rules (or `resetBaseline`) forgets the baselines and broken rules. `enabled: true` also lifts a pause, after the access is checked again.',
      access: 'owner or admin',
      reauth: 'conditional',
      recentAuth: sessionNeedsRecent,
      status: 200,
      params: idParams,
      body: M.monitorPatch,
      response: M.monitorSaved,
      async handle({ principal, params, body, now, audited, storage: st }) {
        requireAdmin(principal);
        const { row, workspace } = await load(st, params.id);
        const stored = savedCheckOf(row);
        const newCheck = body.queries !== undefined || body.customerGroup !== undefined;
        let check = stored;
        if (newCheck || stored === undefined) {
          check = savedFrom(
            body.queries ?? stored?.queries,
            body.customerGroup === undefined ? stored?.customer_group : body.customerGroup,
          );
        }
        let scopeId = row.scopeId;
        let scopeName = row.scopeName;
        if (body.scope !== undefined) {
          const scope = await st.getScopeByName(body.scope);
          if (scope === undefined) throw notFound('scope');
          scopeId = scope.id;
          scopeName = scope.name;
        }
        const enabled = body.enabled ?? row.enabled;
        if (body.enabled === true || newCheck || scopeId !== row.scopeId) {
          await runnable(st, workspace, scopeId, check as SavedCheck);
        }
        const restart =
          newCheck || scopeId !== row.scopeId || body.rules !== undefined || body.resetBaseline === true;
        // Forgotten results are replaced by the next tick, not after a whole interval.
        const rescheduled = restart || body.enabled === true || body.interval !== undefined;
        let secret: string | null = null;
        let hook: { webhookHost: string | null; sealed: string | null } | undefined;
        if (body.webhookUrl === null) hook = { webhookHost: null, sealed: null };
        else if (body.webhookUrl !== undefined) {
          const url = webhookUrl(body.webhookUrl);
          secret = newSecret();
          hook = {
            webhookHost: url.hostname,
            sealed: await sealWebhook(ring, row.id, { url: url.href, secret }),
          };
        }
        const patch: MonitorPatch = {
          scopeId,
          scopeName,
          enabled,
          ...(body.name === undefined ? {} : { name: body.name }),
          ...(body.interval === undefined ? {} : { intervalMinutes: INTERVALS[body.interval] }),
          ...(newCheck ? { input: JSON.stringify(check), inputRevision: row.inputRevision + 1 } : {}),
          ...(body.rules === undefined ? {} : { rules: JSON.stringify({ ...rulesOf(row), ...body.rules }) }),
          // What was reported as lost stays so until a run checks everything again.
          ...(restart
            ? { state: JSON.stringify({ ...EMPTY_STATE, coverage: stateOf(row).coverage }), lastStatus: null }
            : {}),
          // A pause is lifted only by enabling, which checked the access again just now.
          ...(body.enabled === true ? { pausedReason: null } : {}),
          ...(rescheduled ? { nextRunAt: now } : {}),
          ...hook,
        };
        const done = await named(() =>
          st.monitors.update(
            row.id,
            row.revision,
            patch,
            now,
            audited('monitor.update', row.id, { workspaceId: workspace.id }).audit,
          ),
        );
        if (!done) throw conflict('The monitor changed meanwhile. Reload and try again.');
        const after = await load(st, row.id);
        return { monitor: view(after.row, workspace.name), webhookSecret: secret };
      },
    }),
    route({
      method: 'delete',
      path: '/monitors/:id',
      id: 'deleteMonitor',
      summary: 'Delete a monitor with its history',
      access: 'owner or admin',
      status: 204,
      params: idParams,
      async handle({ principal, params, audited, storage: st }) {
        requireAdmin(principal);
        const { row, workspace } = await load(st, params.id);
        await st.monitors.delete(
          row.id,
          audited('monitor.delete', row.id, { workspaceId: workspace.id }).audit,
        );
        return undefined;
      },
    }),
    route({
      method: 'get',
      path: '/monitors/:id/runs',
      id: 'listMonitorRuns',
      summary: 'The stored runs of a monitor, newest first',
      access: 'owner or admin',
      status: 200,
      params: idParams,
      query: M.monitorRunsQuery,
      response: M.monitorRunList,
      async handle({ principal, params, query, storage: st }) {
        requireAdmin(principal);
        const { row } = await load(st, params.id);
        const runs = await st.monitors.runs(row.id, query.limit ?? 20);
        return {
          items: runs.map((run) => {
            const info = monitorRunInfo(run, row);
            return {
              id: run.id,
              ...info,
              queries: info.queries.map((q) => ({ ...q, ranks: [...q.ranks] })),
              transitions: info.transitions.map((t) => ({ ...t })),
              delivery: run.delivery === null ? null : (JSON.parse(run.delivery) as Delivery),
            };
          }),
        };
      },
    }),
    route({
      method: 'post',
      path: '/monitors/:id/webhook-secret',
      id: 'rotateMonitorWebhookSecret',
      summary: 'Make a new webhook signing secret',
      description: 'The old secret stops signing at once. The new one is shown this once.',
      access: 'owner or admin',
      reauth: true,
      recentAuth: true,
      status: 200,
      params: idParams,
      response: M.monitorSecret,
      async handle({ principal, params, now, audited, storage: st }) {
        requireAdmin(principal);
        const { row, workspace } = await load(st, params.id);
        if (row.sealed === null) throw conflict('This monitor has no webhook.');
        const { url } = await openWebhook(ring, row.id, row.sealed);
        const secret = newSecret();
        const done = await st.monitors.update(
          row.id,
          row.revision,
          { sealed: await sealWebhook(ring, row.id, { url, secret }) },
          now,
          audited('monitor.webhook-secret', row.id, { workspaceId: workspace.id }).audit,
        );
        if (!done) throw conflict('The monitor changed meanwhile. Reload and try again.');
        return { webhookSecret: secret };
      },
    }),
  ];
}
