// SPDX-License-Identifier: Apache-2.0
// The task backend of a single-user process (stdio, ADR-0025): the SDK's in-memory store with a bounded number of
// tasks. Everything is gone when the process ends.
import { InMemoryTaskStore, type TaskStore } from '@modelcontextprotocol/server/ext/tasks';
import {
  TASK_MAX_KEPT,
  TASK_MAX_RUNNING,
  TASK_MESSAGES,
  type TaskBackend,
  type TaskWriter,
} from './tasks.ts';

/** JSON-RPC internal error: the code of a task that failed. */
const INTERNAL_ERROR = -32_603;

export interface MemoryTaskBackend extends TaskBackend {
  /** Stops the running work and forgets every task. */
  close(): void;
}

export function createMemoryTasks(options: { now?: () => number } = {}): MemoryTaskBackend {
  const now = options.now ?? Date.now;
  const inner = new InMemoryTaskStore({ now });
  const running = new Set<string>();
  /** Task id to the time the store forgets it. */
  const kept = new Map<string, number>();
  /** Slots taken by tasks being created, so parallel calls cannot all pass the caps. */
  let creating = 0;

  const store: TaskStore = {
    async create(params) {
      for (const [id, expiresAt] of kept) {
        if (expiresAt > now()) continue;
        kept.delete(id);
        running.delete(id);
      }
      if (running.size + creating >= TASK_MAX_RUNNING || kept.size + creating >= TASK_MAX_KEPT) {
        throw new Error('too many tasks');
      }
      creating++;
      try {
        const task = await inner.create(params);
        running.add(task.taskId);
        kept.set(task.taskId, now() + (params.ttlMs ?? 0));
        return task;
      } finally {
        creating--;
      }
    },
    get: (id, access) => inner.get(id, access),
    update: (id, responses, access) => inner.update(id, responses, access),
    cancel: (id, access) => inner.cancel(id, access),
  };

  const writer = (taskId: string): TaskWriter => {
    const handle = inner.handle(taskId);
    let requests = 0;
    const working = (): boolean => !handle.signal.aborted;
    return {
      signal: handle.signal,
      async attempt() {
        if (!working()) return false;
        await handle.status(TASK_MESSAGES.working(++requests));
        return true;
      },
      renew: async () => working(),
      async complete(result) {
        running.delete(taskId);
        await handle.complete(result);
      },
      async fail(message) {
        running.delete(taskId);
        await handle.fail({ code: INTERNAL_ERROR, message });
      },
    };
  };

  return {
    store,
    principal: 'stdio',
    writer,
    // The process stays alive while the work does; nothing else is needed.
    defer: (work) => void work,
    close() {
      inner.close();
      running.clear();
      kept.clear();
    },
  };
}
