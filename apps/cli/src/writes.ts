// SPDX-License-Identifier: Apache-2.0
// The write pipeline on stdio (ADR-0021): the four switches, where the change store lives, and the store itself, a
// local SQLite file opened only when a write tool first needs it. Nothing here imports `node:sqlite` until then.
import { lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { posix, win32 } from 'node:path';
import {
  type ChangeRecord,
  type ChangeStore,
  ErrorCode,
  LbError,
  type Logger,
  type WriteHost,
} from '@livesearch-bridge/core';

const APP_DIR = 'livesearch-bridge';
const DB_FILE = 'changes.db';

type Env = Readonly<Record<string, string | undefined>>;

/** The default place of the change store: the user's state directory, or what the platform has for it. */
export function defaultWritesDbPath(env: Env, platform: NodeJS.Platform): string {
  const set = (v: string | undefined) => (v === undefined || v.trim() === '' ? undefined : v.trim());
  if (platform === 'win32') {
    const base =
      set(env['LOCALAPPDATA']) ?? win32.join(set(env['USERPROFILE']) ?? homedir(), 'AppData', 'Local');
    return win32.join(base, APP_DIR, DB_FILE);
  }
  const home = set(env['HOME']) ?? homedir();
  if (platform === 'darwin') return posix.join(home, 'Library', 'Application Support', APP_DIR, DB_FILE);
  // The XDG specification: a relative value is ignored.
  const state = set(env['XDG_STATE_HOME']);
  const base = state !== undefined && posix.isAbsolute(state) ? state : posix.join(home, '.local', 'state');
  return posix.join(base, APP_DIR, DB_FILE);
}

/** What is at the store's place. `problem` is why it would be refused, in our words. */
export interface StoreState {
  readonly exists: boolean;
  readonly fileMode?: number;
  readonly dirMode?: number;
  readonly problem?: string;
}

const statOf = (path: string) => {
  try {
    return lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
};

const realDir = (path: string): string => {
  try {
    return realpathSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return path;
    throw error;
  }
};

const octal = (mode: number): string => (mode & 0o777).toString(8).padStart(4, '0');

/**
 * Looks at the store without creating anything. A file or a directory that somebody else owns or can write is
 * refused: whoever can change the file could put a change in front of the person or rewrite what undo restores.
 */
export function inspectStore(path: string, platform: NodeJS.Platform = process.platform): StoreState {
  try {
    // The directory may be reached through a link (a home kept elsewhere); what counts is where it leads.
    const dir = statOf(realDir(platform === 'win32' ? win32.dirname(path) : posix.dirname(path)));
    const file = statOf(path);
    const state = {
      exists: file !== undefined,
      ...(file === undefined ? {} : { fileMode: file.mode & 0o777 }),
      ...(dir === undefined ? {} : { dirMode: dir.mode & 0o777 }),
    };
    if (file !== undefined && !file.isFile()) return { ...state, problem: 'it is not a regular file' };
    // Permission bits and owners mean nothing on Windows.
    if (platform === 'win32') return state;
    const uid = process.getuid?.();
    for (const [what, st] of [
      ['its directory', dir],
      ['the file', file],
    ] as const) {
      if (st === undefined) continue;
      if (uid !== undefined && st.uid !== uid)
        return { ...state, problem: `${what} belongs to another user` };
      if ((st.mode & 0o022) !== 0)
        return { ...state, problem: `${what} can be written by others (mode ${octal(st.mode)})` };
    }
    return state;
  } catch {
    return { exists: false, problem: 'it cannot be looked at (check the path and its permissions)' };
  }
}

/** Creates the directory (0700) and checks what is there. Throws with a reason in our words. */
export function prepareStore(path: string, platform: NodeJS.Platform = process.platform): void {
  if (path === ':memory:') return;
  mkdirSync(platform === 'win32' ? win32.dirname(path) : posix.dirname(path), {
    recursive: true,
    mode: 0o700,
  });
  const { problem } = inspectStore(path, platform);
  if (problem !== undefined) throw new StoreRefused(problem);
}

/** A reason of our own, safe to show. */
export class StoreRefused extends Error {}

/** Who a change and its audit row are attributed to is fixed on stdio; only the request id differs by call. */
export type StoreBinder = (requestId: string) => ChangeStore;

export interface OpenedStore {
  readonly bind: StoreBinder;
  close(): Promise<void>;
}

export type StoreOpener = (path: string, now: number) => Promise<OpenedStore>;

export interface LocalWritesOptions {
  readonly dbPath: string;
  readonly perHour: number;
  readonly logger: Logger;
  readonly open: StoreOpener;
}

/** The writes of one stdio process: one local person, approval through the client, one lazily opened store. */
export class LocalWrites {
  readonly #options: LocalWritesOptions;
  #opened: Promise<OpenedStore> | undefined;

  constructor(options: LocalWritesOptions) {
    this.#options = options;
  }

  hostFor(requestId: string): WriteHost {
    const store = async () => (await this.#open()).bind(requestId);
    return {
      store: {
        create: async (change: ChangeRecord, maxPending: number) =>
          (await store()).create(change, maxPending),
        get: async (id) => (await store()).get(id),
        list: async (query) => (await store()).list(query),
        claim: async (input) => (await store()).claim(input),
        finish: async (input) => (await store()).finish(input),
        reject: async (input) => (await store()).reject(input),
      },
      actor: 'local',
      workspaceId: null,
      policy: 'requester',
      prompts: true,
      perHour: this.#options.perHour,
    };
  }

  /** A failure is not remembered: the next call tries again, so fixing the permissions needs no restart. */
  #open(): Promise<OpenedStore> {
    this.#opened ??= this.#options.open(this.#options.dbPath, Date.now()).catch((error: unknown) => {
      this.#opened = undefined;
      const reason = error instanceof StoreRefused ? error.message : 'it cannot be opened';
      this.#options.logger.error('the change store cannot be opened', {
        path: this.#options.dbPath,
        reason: error instanceof Error ? error.message : String(error),
      });
      throw new LbError(
        ErrorCode.WriteRefused,
        `The local change store cannot be used: ${reason}. Nothing can be written; reading tools still work.`,
        {
          hint: 'Run livesearch-bridge doctor, or set LB_WRITES_DB to a file in a directory only you can write.',
        },
      );
    });
    return this.#opened;
  }

  async close(): Promise<void> {
    const opened = this.#opened;
    this.#opened = undefined;
    await (await opened?.catch(() => undefined))?.close();
  }
}
