// SPDX-License-Identifier: Apache-2.0
// Writes on stdio (ADR-0021): the settings and their four switches, the place and permissions of the change store,
// lazy opening, and what doctor reports.
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type FetchLike, silentLogger } from '@livesearch-bridge/core';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  adminTestKeys,
  FAKE_ADMIN_API_KEY,
  FakeLiveSearch,
  MemoryChanges,
} from '../../../packages/core/test/harness/index.ts';
import {
  ConfigError,
  loadConfig,
  parseConfigFile,
  type ServerConfig,
  writeSwitches,
  writeSwitchWarning,
} from '../src/config.ts';
import { doctor } from '../src/doctor.ts';
import { contextFactory, localWrites, selectTools } from '../src/stdio.ts';
import { defaultWritesDbPath, inspectStore, prepareStore, type StoreOpener } from '../src/writes.ts';

const POSIX = process.platform !== 'win32';
const BASE = { LB_ENVIRONMENT_ID: 'lb-test-0000-env', LB_API_KEY: 'lb-test-public-api-key-0001' };
let pem = '';
let dir = '';

beforeAll(async () => {
  pem = (await adminTestKeys()).privatePem;
});
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'lb-writes-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const ADMIN = { LB_ADMIN_API_KEY: FAKE_ADMIN_API_KEY, LB_ADMIN_PRIVATE_KEY_FILE: '/k.pem' };
const ALL = {
  ...ADMIN,
  LB_GROUPS: 'core,admin,writes',
  LB_ADMIN_WRITES: 'on',
  LB_WRITES: 'on',
};
const load = (env: Record<string, string>): ServerConfig => {
  const c = loadConfig({ ...BASE, HOME: dir, ...env }, undefined, {
    readKey: () => ({ text: pem, mode: 0o600 }),
    warn: () => {},
  });
  if (c.kind !== 'ready') throw new Error('not ready');
  return c;
};
const writeTools = (c: ServerConfig) => selectTools(c).filter((t) => t.group === 'writes');

describe('settings', () => {
  it('are off by default, and an empty value (the plugin default) is off', () => {
    for (const env of [
      {},
      { LB_WRITES: '', LB_ADMIN_WRITES: '', LB_WRITES_PER_HOUR: '', LB_WRITES_DB: '' },
    ]) {
      const c = load(env);
      expect(c.writes).toBeUndefined();
      expect(writeTools(c)).toEqual([]);
      expect(writeSwitchWarning(c)).toBeUndefined();
      expect(
        contextFactory(c, { fetch: async () => new Response(), logger: silentLogger })().writes,
      ).toBeUndefined();
    }
  });

  it('offer the write tools only with all four switches, and name the missing ones', () => {
    const on = load(ALL);
    expect(writeTools(on).length).toBeGreaterThan(0);
    expect(on.writes).toMatchObject({ enabled: true, perHour: 30 });
    expect(writeSwitchWarning(on)).toBeUndefined();
    const cases: Array<[Record<string, string>, RegExp]> = [
      [{ LB_GROUPS: 'core,admin' }, /writes group/],
      [{ LB_WRITES: 'off' }, /LB_WRITES=on/],
      [{ LB_ADMIN_WRITES: 'off' }, /LB_ADMIN_WRITES=on/],
      [{ LB_ADMIN_API_KEY: '', LB_ADMIN_PRIVATE_KEY_FILE: '' }, /admin credential \(LB_ADMIN_API_KEY/],
    ];
    for (const [change, missing] of cases) {
      const c = load({ ...ALL, ...change });
      expect(writeTools(c), missing.source).toEqual([]);
      expect(writeSwitches(c).missing).toHaveLength(1);
      expect(writeSwitchWarning(c)).toMatch(missing);
      expect(localWrites(c, silentLogger)).toBeUndefined();
    }
  });

  it('the admin group alone warns about nothing', () => {
    expect(writeSwitchWarning(load({ ...ADMIN, LB_GROUPS: 'core,admin' }))).toBeUndefined();
  });

  it('refuse bad values', () => {
    for (const [env, message] of [
      [{ LB_WRITES: 'yes' }, /LB_WRITES must be one of on, off/],
      [{ LB_ADMIN_WRITES: '1' }, /LB_ADMIN_WRITES must be/],
      [{ LB_WRITES_PER_HOUR: '0' }, /integer from 1 to 1000/],
      [{ LB_WRITES_PER_HOUR: '1001' }, /integer from 1 to 1000/],
      [{ LB_WRITES_DB: 'changes.db' }, /absolute path/],
    ] as const) {
      expect(() => load(env)).toThrow(message);
      expect(() => load(env)).toThrow(ConfigError);
    }
  });

  it('are read from a file: writes per scope in the admin block, a boolean', () => {
    const yaml = (writes: string) => `
defaults:
  environmentId: lb-test-0000-env
  apiKey: \${K}
scopes:
  a:
    admin: { apiKey: "\${A}", privateKeyFile: /k.pem, writes: ${writes} }
  b:
    admin: { apiKey: "\${A}", privateKeyFile: /k.pem }
`;
    const env = { K: BASE.LB_API_KEY, A: FAKE_ADMIN_API_KEY };
    const options = { readKey: () => ({ text: pem, mode: 0o600 }) };
    const f = parseConfigFile(yaml('true'), env, options);
    expect(f.writesRequested).toBe(true);
    expect(f.scopes.map((s) => s.api !== 'optimizer' && s.admin?.writes === true)).toEqual([true, false]);
    expect(parseConfigFile(yaml('false'), env, options).writesRequested).toBeUndefined();
    expect(() => parseConfigFile(yaml('on'), env, options)).toThrow(/writes must be true or false/);
    const c = loadConfig(
      { ...env, LB_CONFIG: '/c.yaml', LB_WRITES: 'on', LB_GROUPS: 'core,writes', HOME: dir },
      () => yaml('true'),
      options,
    );
    expect(c.kind === 'ready' && writeSwitches(c).missing).toEqual([]);
    expect(() =>
      loadConfig({ ...env, LB_CONFIG: '/c.yaml', LB_ADMIN_WRITES: 'on' }, () => yaml('true'), options),
    ).toThrow(/LB_ADMIN_WRITES does not apply with LB_CONFIG/);
  });

  it('put the store under the state directory of the platform', () => {
    expect(defaultWritesDbPath({ HOME: '/home/a' }, 'linux')).toBe(
      '/home/a/.local/state/livesearch-bridge/changes.db',
    );
    expect(defaultWritesDbPath({ HOME: '/home/a', XDG_STATE_HOME: '/s' }, 'linux')).toBe(
      '/s/livesearch-bridge/changes.db',
    );
    expect(defaultWritesDbPath({ HOME: '/home/a', XDG_STATE_HOME: 'rel' }, 'linux')).toContain(
      '/.local/state/',
    );
    expect(defaultWritesDbPath({ HOME: '/Users/a' }, 'darwin')).toBe(
      '/Users/a/Library/Application Support/livesearch-bridge/changes.db',
    );
    expect(defaultWritesDbPath({ LOCALAPPDATA: 'C:\\Users\\a\\AppData\\Local' }, 'win32')).toBe(
      'C:\\Users\\a\\AppData\\Local\\livesearch-bridge\\changes.db',
    );
  });
});

describe.runIf(POSIX)('the place of the change store', () => {
  it('creates a private directory, and creates no file when only looking', () => {
    const path = join(dir, 'state', 'changes.db');
    expect(inspectStore(path)).toEqual({ exists: false });
    expect(existsSync(join(dir, 'state'))).toBe(false);
    prepareStore(path);
    expect(statSync(join(dir, 'state')).mode & 0o777).toBe(0o700);
    expect(existsSync(path)).toBe(false);
  });

  it('refuses a directory or a file others can write, and a link', () => {
    const path = join(dir, 'changes.db');
    chmodSync(dir, 0o777);
    expect(() => prepareStore(path)).toThrow(/directory can be written by others/);
    chmodSync(dir, 0o700);
    writeFileSync(path, '');
    chmodSync(path, 0o620);
    expect(() => prepareStore(path)).toThrow(/file can be written by others/);
    rmSync(path);
    writeFileSync(join(dir, 'other'), '');
    symlinkSync(join(dir, 'other'), path);
    expect(() => prepareStore(path)).toThrow(/not a regular file/);
  });

  it('follows a linked directory and judges where it leads', () => {
    mkdirSync(join(dir, 'real'), { mode: 0o700 });
    symlinkSync(join(dir, 'real'), join(dir, 'linked'));
    expect(() => prepareStore(join(dir, 'linked', 'changes.db'))).not.toThrow();
    chmodSync(join(dir, 'real'), 0o777);
    expect(() => prepareStore(join(dir, 'linked', 'changes.db'))).toThrow(
      /directory can be written by others/,
    );
  });
});

describe('the store', () => {
  it('opens on first use only, and a failure refuses the write and is retried', async () => {
    let opens = 0;
    const open: StoreOpener = async () => {
      opens++;
      if (opens === 1) throw new Error('disk says no');
      const store = new MemoryChanges();
      return { bind: () => store, close: async () => {} };
    };
    const writes = localWrites(load(ALL), silentLogger, open);
    const host = writes?.hostFor('r1');
    expect(opens).toBe(0);
    expect(host).toMatchObject({ actor: 'local', workspaceId: null, policy: 'requester', perHour: 30 });
    expect(host?.pageUrl).toBeUndefined();
    await expect(host?.store.get('x')).rejects.toMatchObject({ code: 'LB_WRITE_REFUSED' });
    await expect(host?.store.get('x')).resolves.toBeUndefined();
    await expect(writes?.hostFor('r2').store.list({ workspaceId: null, limit: 1 })).resolves.toEqual([]);
    expect(opens).toBe(2);
    await writes?.close();
  });
});

describe('doctor', () => {
  const run = async (env: Record<string, string>) => {
    const fake = new FakeLiveSearch({ admin: {} });
    const lines: string[] = [];
    const config = load(env);
    const code = await doctor(config, { fetch: fake.fetch as FetchLike, logger: silentLogger }, (l) =>
      lines.push(l),
    );
    return { code, text: lines.join('\n'), fake };
  };

  it('reports the switches and the store without creating or writing anything', async () => {
    const path = join(dir, 'state', 'changes.db');
    const r = await run({ ...ALL, LB_WRITES_DB: path });
    expect(r.text).toContain('Writes: on. writes group on, LB_WRITES on, scopes that allow writes: default.');
    expect(r.text).toContain(`Change store: ${path} (not created yet). Limit: 30 writes per hour.`);
    expect(r.text).toContain('writes allowed');
    expect(existsSync(path)).toBe(false);
    expect(r.fake.admin.mutations).toEqual([]);
    expect(r.fake.admin.refusedMutations).toEqual([]);
  });

  it('says what is missing, and nothing about a store that is not used', async () => {
    const r = await run({ ...ALL, LB_WRITES: 'off' });
    expect(r.text).toContain('Writes need: LB_WRITES=on.');
    expect(r.text).not.toContain('Change store');
  });

  it.runIf(POSIX)('fails on a store others can write', async () => {
    chmodSync(dir, 0o777);
    const r = await run({ ...ALL, LB_WRITES_DB: join(dir, 'changes.db') });
    expect(r.text).toContain('Change store refused');
    expect(r.code).toBe(1);
  });
});
