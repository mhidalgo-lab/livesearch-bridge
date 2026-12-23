// SPDX-License-Identifier: Apache-2.0
// `admin monitors` against the local database (ADR-0022). The webhook URL comes from stdin and is never printed back.
import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { adminCommand } from '../src/admin/index.ts';
import {
  FAKE_API_KEY,
  FAKE_ENVIRONMENT_ID,
  FakeLiveSearch,
  MASTER_KEY,
  removeDir,
  tempDir,
} from './admin/harness.ts';

let dir: string;
let env: Record<string, string>;
beforeEach(() => {
  dir = tempDir();
  const keyFile = join(dir, 'master.key');
  writeFileSync(keyFile, `${MASTER_KEY}\n`);
  chmodSync(keyFile, 0o600);
  env = {
    LB_DB_PATH: join(dir, 'team.db'),
    LB_MASTER_KEY_FILE: keyFile,
    LB_WEBHOOK_HOSTS: 'hooks.example.com',
  };
});
afterEach(() => removeDir(dir));

async function admin(argv: string[], stdin = '') {
  const out: string[] = [];
  const err: string[] = [];
  const fake = new FakeLiveSearch();
  const code = await adminCommand(
    argv,
    { env, out: (t) => out.push(t), err: (t) => err.push(t) },
    { secrets: { readStdin: async () => stdin, prompt: () => undefined }, fetch: fake.fetch },
  );
  return { code, out: out.join('\n'), err: err.join('\n') };
}

describe('admin monitors', () => {
  it('creates, lists, changes and deletes a monitor', async () => {
    await admin(['init', '--name', 'Ada', '--workspace', 'team']);
    await admin(['credentials', 'create', '--name', 'main', '--key-stdin'], FAKE_API_KEY);
    await admin([
      'scopes',
      'create',
      '--name',
      'shop',
      '--credential',
      'main',
      '--api',
      'search',
      '--environment-id',
      FAKE_ENVIRONMENT_ID,
    ]);
    const set = await admin(['workspaces', 'set-scopes', 'team', '--scopes', 'shop']);
    expect(set.code, set.err).toBe(0);
    const file = join(dir, 'monitor.json');
    writeFileSync(file, JSON.stringify({ queries: [{ phrase: 'tent', expect_skus: ['TENT-2P'] }] }));

    const made = await admin(
      [
        'monitors',
        'create',
        '--workspace',
        'team',
        '--scope',
        'shop',
        '--name',
        'Top',
        '--every',
        '6h',
        '--file',
        file,
        '--webhook-url-stdin',
        '--json',
      ],
      'https://hooks.example.com/path-secret\n',
    );
    expect(made.code, made.err).toBe(0);
    const { monitor, webhookSecret } = JSON.parse(made.out);
    expect(webhookSecret).toMatch(/^whsec_/);
    expect(monitor).toMatchObject({ interval: '6h', webhookHost: 'hooks.example.com' });

    const list = await admin(['monitors', 'list', '--workspace', 'team']);
    expect(list.out).toContain('Top');
    const shown = await admin(['monitors', 'get', monitor.id]);
    expect(shown.out + list.out).not.toContain('path-secret');
    expect((await admin(['monitors', 'update', monitor.id, '--disable', '--no-webhook'])).code).toBe(0);
    expect((await admin(['monitors', 'history', monitor.id])).out).toContain('(none)');
    expect((await admin(['monitors', 'rotate-secret', monitor.id])).code).not.toBe(0);
    expect((await admin(['monitors', 'delete', monitor.id])).code).toBe(0);
    expect((await admin(['monitors', 'list'])).out).toContain('(none)');
  });
});
