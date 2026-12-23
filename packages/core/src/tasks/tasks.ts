// SPDX-License-Identifier: Apache-2.0
// MCP Tasks for the long read tools (ADR-0025). The protocol side (tasks/get, tasks/cancel, capability checks) is the
// SDK's `TasksExtension`; this file runs the tool after the task handle was answered. A host supplies a `TaskBackend`:
// where tasks are kept, whose they are and how work outlives the response. Every upstream attempt of a task asks the
// store first, so a cancelled, expired or timed-out task sends nothing more.
import type { CallToolResult, ServerContext } from '@modelcontextprotocol/server';
import type { TaskStore, TasksExtension } from '@modelcontextprotocol/server/ext/tasks';
import type { LimiterSource, ToolContext } from '../context.ts';
import { ErrorCode, LbError } from '../errors.ts';
import { scopeFingerprint } from '../livesearch/scope.ts';
import type { FetchLike } from '../outbound.ts';

/** How long a task and its result are kept, from creation. */
export const TASK_TTL_MS: number = 10 * 60_000;
/** The polling interval suggested to the client. */
export const TASK_POLL_MS: number = 2_000;
/** Largest stored result (the JSON of the tool result), in UTF-8 bytes. */
export const TASK_MAX_RESULT_BYTES: number = 256 * 1024;
/** Tasks of one caller that may be working at once; a call beyond it runs synchronously. */
export const TASK_MAX_RUNNING: number = 3;
/** Tasks of one caller kept at once (working and finished); a call beyond it runs synchronously. */
export const TASK_MAX_KEPT: number = 20;
/** A working task whose owner has not renewed it for this long is reported as failed. */
export const TASK_LEASE_MS: number = 60_000;
/** How often running work renews its lease and notices a cancellation made elsewhere. */
export const TASK_HEARTBEAT_MS: number = 10_000;

/** `statusMessage` and failure texts: our own words, never anything from upstream. */
export const TASK_MESSAGES: Readonly<{
  working: (requests: number) => string;
  outOfTime: string;
  lost: string;
  tooLarge: string;
  internal: string;
}> = Object.freeze({
  working: (requests: number) => `Working: ${requests} upstream request(s) started.`,
  outOfTime:
    'The task ran out of time on this server. Call the tool again without tasks, or ask for fewer checks.',
  lost: 'The server stopped before the task finished. Call the tool again.',
  tooLarge: 'The result is too large to keep for a task. Call the tool again without tasks, or ask for less.',
  internal: 'The task failed inside the server. Call the tool again.',
});

/** What `TaskStore.create` receives as `context`: enough to check the caller's access again when the task is read. */
export interface TaskContext {
  readonly tool: string;
  /** `name:fingerprint` of every scope the call reads. */
  readonly scopes: readonly string[];
}

/** The writer side of one task. Every method is a no-op (or false) once the task is no longer working. */
export interface TaskWriter {
  /** Aborted when the task is cancelled in this process. */
  readonly signal?: AbortSignal;
  /** Records one more upstream attempt and renews the lease; false: send nothing more. */
  attempt(): Promise<boolean>;
  /** Renews the lease; false: the task is no longer working. */
  renew(): Promise<boolean>;
  complete(result: CallToolResult): Promise<void>;
  fail(message: string): Promise<void>;
}

export interface TaskBackend {
  /** Scoped to one caller: `create` throws when a cap is reached. */
  readonly store: TaskStore;
  /** Who the tasks of this request belong to. */
  readonly principal: string;
  writer(taskId: string): TaskWriter;
  /** Keeps `work` running after the response was sent. */
  defer(work: Promise<void>): void;
  /** Longest a task may run on this host; unset: no limit of its own. */
  readonly maxRunMs?: number | undefined;
}

/** The scopes a call reads, from its parsed arguments; undefined when one is unknown (the call will say so). */
export function scopesRead(input: unknown, ctx: ToolContext): string[] | undefined {
  const args = (input ?? {}) as { scope?: unknown; compare?: Array<{ scope?: unknown }> };
  const named = Array.isArray(args.compare) ? args.compare.map((t) => t.scope) : [args.scope];
  try {
    const found = named.map((name) => {
      const scope = ctx.scopes.get(typeof name === 'string' ? name : undefined);
      return `${scope.name}:${scopeFingerprint(scope)}`;
    });
    return [...new Set(found)];
  } catch {
    return undefined;
  }
}

/** The context of a task's work: the same services, but nothing is sent once the task is not wanted. */
export function guardedContext(ctx: ToolContext, writer: TaskWriter, abort: AbortController): ToolContext {
  const cancelled = () => new LbError(ErrorCode.Cancelled, 'The task was cancelled or ran out of time.');
  const check = (): void => {
    if (abort.signal.aborted) throw cancelled();
  };
  const inner = ctx.services.limiters;
  const limiters: LimiterSource = {
    for(credentialId) {
      const limiter = inner.for(credentialId);
      return {
        async run<T>(task: () => Promise<T>): Promise<T> {
          // Asked before the host's limiter, so a refused attempt is not charged; checked again after the queue.
          check();
          if (!(await writer.attempt())) abort.abort();
          check();
          // A call waiting in the queue of the credential leaves it at once; a started one ends through its fetch.
          let started = false;
          let stop: () => void = () => undefined;
          const work = limiter.run(() => {
            started = true;
            check();
            return task();
          });
          const stopped = new Promise<never>((_, reject) => {
            stop = () => {
              if (!started) reject(cancelled());
            };
            abort.signal.addEventListener('abort', stop, { once: true });
          });
          try {
            return await Promise.race([work, stopped]);
          } finally {
            abort.signal.removeEventListener('abort', stop);
          }
        },
      };
    },
  };
  const upstream = ctx.services.fetch;
  const fetch: FetchLike = (url, init) =>
    upstream(url, {
      ...init,
      signal: init?.signal ? AbortSignal.any([init.signal, abort.signal]) : abort.signal,
    });
  return Object.freeze({ ...ctx, stopped: abort.signal, services: { ...ctx.services, limiters, fetch } });
}

/** Runs the work of a created task to its end. Never rejects. */
async function execute(
  backend: TaskBackend,
  taskId: string,
  ctx: ToolContext,
  run: (ctx: ToolContext, stopped: AbortSignal) => Promise<CallToolResult>,
): Promise<void> {
  const abort = new AbortController();
  const quietly = (work: Promise<unknown>): Promise<unknown> =>
    work.catch((error: unknown) => ctx.logger.error('task store failed', { error }));
  let beat: ReturnType<typeof setInterval> | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    const writer = backend.writer(taskId);
    if (writer.signal?.aborted) abort.abort();
    writer.signal?.addEventListener('abort', () => abort.abort(), { once: true });
    beat = setInterval(() => {
      void quietly(writer.renew().then((working) => (working ? undefined : abort.abort())));
    }, TASK_HEARTBEAT_MS);
    if (backend.maxRunMs !== undefined) {
      deadline = setTimeout(() => {
        void quietly(writer.fail(TASK_MESSAGES.outOfTime));
        abort.abort();
      }, backend.maxRunMs);
    }
    try {
      const result = await run(guardedContext(ctx, writer, abort), abort.signal);
      // The store keeps the first outcome: after a cancel or a time-out this changes nothing. What is left when the
      // work was stopped is a server that is closing.
      if (abort.signal.aborted) await writer.fail(TASK_MESSAGES.lost);
      else if (new TextEncoder().encode(JSON.stringify(result)).byteLength > TASK_MAX_RESULT_BYTES)
        await writer.fail(TASK_MESSAGES.tooLarge);
      else await writer.complete(result);
    } catch (error) {
      ctx.logger.error('task failed', { error });
      await writer.fail(TASK_MESSAGES.internal);
    }
  } catch (error) {
    // The task stays `working` until its lease ends, and is then reported as failed.
    ctx.logger.error('task store failed', { error });
  } finally {
    clearInterval(beat);
    clearTimeout(deadline);
  }
}

export interface StartTask {
  readonly extension: TasksExtension;
  readonly backend: TaskBackend;
  readonly mcp: ServerContext;
  readonly tool: string;
  /** The parsed arguments. */
  readonly input: unknown;
  readonly ctx: ToolContext;
  /** `stopped` is aborted once the task is cancelled or out of time. */
  readonly run: (ctx: ToolContext, stopped: AbortSignal) => Promise<CallToolResult>;
}

/**
 * Creates a task and starts its work; returns the handle to answer with. Undefined: run the call synchronously (a cap
 * is reached, the store failed, or the arguments name an unknown scope).
 */
export async function startTask(start: StartTask): Promise<CallToolResult | undefined> {
  const { extension, backend, mcp, ctx } = start;
  const scopes = scopesRead(start.input, ctx);
  if (scopes === undefined) return undefined;
  const context: TaskContext = { tool: start.tool, scopes };
  let handle: Awaited<ReturnType<TasksExtension['create']>>;
  try {
    handle = await extension.create(mcp, {
      ttlMs: TASK_TTL_MS,
      pollIntervalMs: TASK_POLL_MS,
      context: { ...context },
    });
  } catch (error) {
    ctx.logger.warn('task not created, running the call now', { tool: start.tool, error });
    return undefined;
  }
  backend.defer(execute(backend, handle.taskId, ctx, start.run));
  return handle;
}
