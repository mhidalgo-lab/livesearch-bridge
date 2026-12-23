// SPDX-License-Identifier: Apache-2.0
// MCP Tasks on the team server (ADR-0025): records in the shared database, one backend per request. A task belongs to
// the user, the workspace and the credential that created it. Each `tasks/*` request passes authentication and access
// resolution like any other, and a result is given only while the caller still holds the tool and every scope it read.
import {
  type Clock,
  type Logger,
  type Random,
  type ScopeSet,
  scopeFingerprint,
  TASK_LEASE_MS,
  TASK_MAX_KEPT,
  TASK_MAX_RUNNING,
  TASK_MESSAGES,
  TASK_POLL_MS,
  TASK_TTL_MS,
  type TaskBackend,
  type TaskContext,
  type TaskWriter,
  uuidV4,
} from '@livesearch-bridge/core';
import type { Storage, TaskRow } from '@livesearch-bridge/storage';

/** JSON-RPC internal error: the code of a task that failed. */
const INTERNAL_ERROR = -32_603;

type DetailedTask = NonNullable<Awaited<ReturnType<TaskBackend['store']['get']>>>;

export interface TaskRequest {
  readonly storage: Pick<Storage, 'tasks'>;
  readonly clock: Clock;
  readonly random: Random;
  readonly logger: Logger;
  readonly userId: string;
  readonly workspaceId: string;
  readonly principal: string;
  /** The tools and scopes the caller holds now. */
  readonly tools: ReadonlySet<string>;
  readonly scopes: ScopeSet;
  /** Tasks running in this process, so a cancel that arrives here stops the work at once. One per app. */
  readonly running: Map<string, AbortController>;
  readonly defer: (work: Promise<void>) => void;
  readonly maxRunMs?: number | undefined;
  /** The host is closing. */
  readonly stop?: AbortSignal | undefined;
}

/** True while the caller still holds what the task read. */
function stillAllowed(row: TaskRow, request: TaskRequest): boolean {
  if (row.workspaceId !== request.workspaceId || !request.tools.has(row.tool)) return false;
  const held = new Set(
    request.scopes.names().map((name) => `${name}:${scopeFingerprint(request.scopes.get(name))}`),
  );
  return (JSON.parse(row.scopes) as string[]).every((scope) => held.has(scope));
}

function detailed(row: TaskRow): DetailedTask {
  const base = {
    taskId: row.id,
    createdAt: new Date(row.createdAt).toISOString(),
    lastUpdatedAt: new Date(row.updatedAt).toISOString(),
    ttlMs: row.expiresAt - row.createdAt,
    pollIntervalMs: TASK_POLL_MS,
  };
  switch (row.status) {
    case 'working':
      return { ...base, status: 'working', statusMessage: TASK_MESSAGES.working(row.progress) };
    case 'completed':
      return { ...base, status: 'completed', result: JSON.parse(row.result ?? '{"content":[]}') };
    case 'failed': {
      const message = row.message ?? TASK_MESSAGES.internal;
      return { ...base, status: 'failed', statusMessage: message, error: { code: INTERNAL_ERROR, message } };
    }
    case 'cancelled':
      return { ...base, status: 'cancelled' };
  }
}

export function requestTasks(request: TaskRequest): TaskBackend {
  const { storage, clock, principal, running } = request;
  const read = async (id: string, as: string | undefined): Promise<TaskRow | undefined> => {
    if (as !== principal) return undefined;
    const row = await storage.tasks.get(id, principal, clock.now(), TASK_MESSAGES.lost);
    return row !== undefined && stillAllowed(row, request) ? row : undefined;
  };

  const writer = (id: string): TaskWriter => {
    const local = new AbortController();
    running.set(id, local);
    const renew = async (attempts: number): Promise<boolean> => {
      if (local.signal.aborted) return false;
      const now = clock.now();
      return storage.tasks.renew(id, now, now + TASK_LEASE_MS, attempts);
    };
    const settle = async (
      status: 'completed' | 'failed',
      result: string | null,
      message: string | null,
    ): Promise<void> => {
      running.delete(id);
      await storage.tasks.settle(id, { status, result, message, now: clock.now() });
    };
    return {
      signal: request.stop === undefined ? local.signal : AbortSignal.any([local.signal, request.stop]),
      attempt: () => renew(1),
      renew: () => renew(0),
      complete: (result) => settle('completed', JSON.stringify(result), null),
      fail: (message) => settle('failed', null, message),
    };
  };

  return {
    principal,
    writer,
    defer: request.defer,
    maxRunMs: request.maxRunMs,
    store: {
      async create(params) {
        const context = params.context as unknown as TaskContext;
        const now = clock.now();
        const ttl = params.ttlMs ?? TASK_TTL_MS;
        const row: TaskRow = {
          id: uuidV4(request.random),
          userId: request.userId,
          workspaceId: request.workspaceId,
          principal,
          tool: context.tool,
          scopes: JSON.stringify(context.scopes),
          status: 'working',
          progress: 0,
          result: null,
          message: null,
          createdAt: now,
          updatedAt: now,
          leaseUntil: now + TASK_LEASE_MS,
          expiresAt: now + ttl,
        };
        const stored = await storage.tasks.create(row, {
          maxRunning: TASK_MAX_RUNNING,
          maxKept: TASK_MAX_KEPT,
        });
        if (!stored) throw new Error('too many tasks');
        const { statusMessage: _none, ...task } = detailed(row) as DetailedTask & { statusMessage?: string };
        return task as Awaited<ReturnType<TaskBackend['store']['create']>>;
      },
      async get(id, access) {
        const row = await read(id, access?.principal);
        return row === undefined ? undefined : detailed(row);
      },
      // No task asks for input, so there is nothing to answer.
      update: async (id, _responses, access) => (await read(id, access?.principal)) !== undefined,
      async cancel(id, access) {
        if ((await read(id, access?.principal)) === undefined) return false;
        await storage.tasks.cancel(id, principal, clock.now());
        running.get(id)?.abort();
        return true;
      },
    },
  };
}
