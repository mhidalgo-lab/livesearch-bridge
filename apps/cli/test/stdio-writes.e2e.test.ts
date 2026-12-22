// SPDX-License-Identifier: Apache-2.0
// Writes end to end on stdio (ADR-0021): the CLI as a child process, a real SDK client, the writable fake over
// loopback and a real SQLite change store.
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  adminTestKeys,
  FAKE_ADMIN_API_KEY,
  FAKE_API_KEY,
  FAKE_ENVIRONMENT_ID,
  FakeLiveSearch,
} from '../../../packages/core/test/harness/index.ts';
import { type FakeHttpServer, serveFake } from './fake-server.ts';

const ENTRY = fileURLToPath(new URL('../src/index.ts', import.meta.url));
const NEW = { type: 'one_way', anchor: 'stove', terms: ['burner'] };

let fake: FakeLiveSearch;
let server: FakeHttpServer;
let dir = '';
let env: Record<string, string> = {};
const clients: Client[] = [];

beforeEach(async () => {
  fake = new FakeLiveSearch({ admin: { writable: true } });
  server = await serveFake(fake);
  dir = mkdtempSync(join(tmpdir(), 'lb-writes-e2e-'));
  writeFileSync(join(dir, 'key.pem'), (await adminTestKeys()).privatePem, { mode: 0o600 });
  env = {
    PATH: process.env['PATH'] ?? '',
    HOME: dir,
    LB_ENVIRONMENT_ID: FAKE_ENVIRONMENT_ID,
    LB_API_KEY: FAKE_API_KEY,
    LB_TEST_ENDPOINT: server.endpoint,
    LB_GROUPS: 'core,admin,writes',
    LB_ADMIN_API_KEY: FAKE_ADMIN_API_KEY,
    LB_ADMIN_PRIVATE_KEY_FILE: join(dir, 'key.pem'),
    LB_ADMIN_WRITES: 'on',
    LB_WRITES: 'on',
    LB_WRITES_DB: join(dir, 'state', 'changes.db'),
  };
});

afterEach(async () => {
  for (const c of clients.splice(0)) await c.close();
  await server.close();
  rmSync(dir, { recursive: true, force: true });
});

interface Result {
  readonly isError?: boolean;
  readonly content: Array<{ text?: string }>;
  readonly structuredContent?: Record<string, unknown>;
}

/** A client that answers every approval with `approve`; undefined: it declares no elicitation. */
async function start(approve?: boolean, extra: Record<string, string> = {}) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--conditions=source', ENTRY],
    env: { ...env, ...extra },
    stderr: 'ignore',
  });
  const client = new Client(
    { name: 'e2e', version: '0.0.0' },
    approve === undefined ? {} : { capabilities: { elicitation: { form: {} } } },
  );
  const asked: string[] = [];
  if (approve !== undefined)
    client.setRequestHandler('elicitation/create', (async (r: { params: { message: string } }) => {
      asked.push(r.params.message);
      return approve ? { action: 'accept', content: { approve: true } } : { action: 'decline' };
    }) as never);
  await client.connect(transport);
  clients.push(client);
  const call = async (name: string, args: Record<string, unknown> = {}) =>
    (await client.callTool({ name, arguments: args })) as Result;
  return { client, call, asked };
}

const text = (r: Result) => r.content.map((c) => c.text ?? '').join('\n');

describe('writes over stdio', () => {
  it('applies an approved change once and remembers it in a private file', async () => {
    const s = await start(true);
    const r = await s.call('create_synonym_group', NEW);
    expect(r.structuredContent?.['status']).toBe('applied');
    expect(s.asked[0]).toContain('"burner"');
    expect(fake.admin.mutations).toHaveLength(1);
    const listed = await s.call('list_changes');
    expect(text(listed)).toContain('applied');
    if (process.platform !== 'win32') {
      expect(statSync(env['LB_WRITES_DB'] as string).mode & 0o777).toBe(0o600);
      expect(statSync(join(dir, 'state')).mode & 0o777).toBe(0o700);
    }
  });

  it('writes nothing when the person declines', async () => {
    const s = await start(false);
    const r = await s.call('create_synonym_group', NEW);
    expect(r.structuredContent?.['status']).toBe('rejected');
    expect(fake.admin.mutations).toHaveLength(0);
  });

  it('only previews for a client without elicitation, and opens no store', async () => {
    const s = await start();
    const r = await s.call('create_synonym_group', NEW);
    expect(r.structuredContent?.['status']).toBe('preview_only');
    expect(fake.admin.mutations).toHaveLength(0);
    expect(existsSync(env['LB_WRITES_DB'] as string)).toBe(false);
  });

  it('counts the hourly limit across processes that share the store', async () => {
    const limit = { LB_WRITES_PER_HOUR: '1' };
    const first = await start(true, limit);
    expect((await first.call('create_synonym_group', NEW)).structuredContent?.['status']).toBe('applied');
    const second = await start(true, limit);
    const r = await second.call('create_synonym_group', { ...NEW, anchor: 'pot' });
    expect(text(r)).toContain('LB_WRITE_LIMIT');
    expect(fake.admin.mutations).toHaveLength(1);
  });

  it('keeps reading when the store cannot be opened', async () => {
    writeFileSync(join(dir, 'blocker'), '');
    const s = await start(true, { LB_WRITES_DB: join(dir, 'blocker', 'changes.db') });
    expect(text(await s.call('create_synonym_group', NEW))).toContain('LB_WRITE_REFUSED');
    expect((await s.call('list_synonyms')).isError).toBeFalsy();
    expect(fake.admin.mutations).toHaveLength(0);
  });
});

/** Runs the server on raw frames: every line of stdout, and whether the database driver was ever loaded. */
async function raw(extra: Record<string, string>, calls: readonly string[]) {
  const probe =
    "data:text/javascript,process.on('exit',()=>process.stderr.write('sqlite-loaded='+process.moduleLoadList.some((m)=>m.includes('sqlite'))))";
  const child = spawn(process.execPath, ['--conditions=source', '--import', probe, ENTRY], {
    env: { ...env, ...extra },
  });
  let out = '';
  let err = '';
  let wake = () => {};
  child.stdout.on('data', (d: Buffer) => {
    out += d.toString();
    wake();
  });
  child.stderr.on('data', (d: Buffer) => {
    err += d.toString();
  });
  const send = (message: Record<string, unknown>) =>
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  const answered = async (id: number) => {
    while (!out.includes(`"id":${id}`)) await new Promise<void>((resolve) => (wake = resolve));
  };
  send({
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'raw', version: '0' } },
  });
  await answered(1);
  send({ method: 'notifications/initialized' });
  let id = 2;
  for (const name of calls) {
    send({ id, method: 'tools/call', params: { name, arguments: {} } });
    await answered(id++);
  }
  child.stdin.end();
  await new Promise((resolve) => child.once('close', resolve));
  return { lines: out.split('\n').filter((l) => l !== ''), err };
}

describe('the process', () => {
  it('writes only MCP frames to stdout, also while it opens the store', async () => {
    const r = await raw({}, ['list_changes']);
    for (const line of r.lines) expect(JSON.parse(line)).toMatchObject({ jsonrpc: '2.0' });
    expect(r.lines.length).toBeGreaterThanOrEqual(2);
    expect(r.err).toContain('sqlite-loaded=true');
    expect(r.err).not.toContain(FAKE_ADMIN_API_KEY);
  });

  it('never loads the database driver with writes off', async () => {
    const r = await raw({ LB_WRITES: 'off' }, ['whoami']);
    expect(r.err).toContain('sqlite-loaded=false');
    expect(r.err).toContain('Writes are off: missing LB_WRITES=on');
    expect(existsSync(env['LB_WRITES_DB'] as string)).toBe(false);
  });
});
