// SPDX-License-Identifier: Apache-2.0
// MCP Tasks over stdio (ADR-0025): the CLI as a child process, raw 2026-07-28 messages on stdin.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  FAKE_API_KEY,
  FAKE_ENVIRONMENT_ID,
  FakeLiveSearch,
} from '../../../packages/core/test/harness/index.ts';
import {
  modernRequest,
  type RpcAnswer,
  TASKS_CAPABILITY,
} from '../../../packages/core/test/harness/modern.ts';
import { type FakeHttpServer, serveFake } from './fake-server.ts';

const ENTRY = fileURLToPath(new URL('../src/index.ts', import.meta.url));
let server: FakeHttpServer;

beforeAll(async () => {
  server = await serveFake(new FakeLiveSearch());
});
afterAll(() => server.close());

function start(extra: Record<string, string> = {}) {
  const child = spawn(process.execPath, ['--conditions=source', ENTRY], {
    env: {
      PATH: process.env['PATH'] ?? '',
      LB_ENVIRONMENT_ID: FAKE_ENVIRONMENT_ID,
      LB_API_KEY: FAKE_API_KEY,
      LB_TEST_ENDPOINT: server.endpoint,
      ...extra,
    },
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const waiting = new Map<number, (answer: RpcAnswer) => void>();
  createInterface({ input: child.stdout }).on('line', (line) => {
    const message = JSON.parse(line) as RpcAnswer & { id: number };
    waiting.get(message.id)?.(message);
  });
  let id = 0;
  return {
    async rpc(method: string, params: Record<string, unknown>): Promise<RpcAnswer> {
      const body = JSON.parse(await modernRequest('http://x', method, params, TASKS_CAPABILITY).text());
      const next = ++id;
      const answer = new Promise<RpcAnswer>((resolve) => waiting.set(next, resolve));
      child.stdin.write(`${JSON.stringify({ ...body, id: next })}\n`);
      return answer;
    },
    stop: () => child.kill(),
  };
}

const SCAN = { name: 'scan_listing_quality', arguments: { phrase: 'tent' } };

describe('stdio tasks', () => {
  it('creates a task and reads its result', async () => {
    const cli = start();
    try {
      const created = await cli.rpc('tools/call', SCAN);
      expect(created.result).toMatchObject({ resultType: 'task', status: 'working' });
      const taskId = created.result.taskId as string;
      await expect
        .poll(async () => (await cli.rpc('tasks/get', { taskId })).result?.status, { timeout: 10_000 })
        .toBe('completed');
      const done = await cli.rpc('tasks/get', { taskId });
      expect(done.result.result.content[0].text).toContain('<untrusted-data');
    } finally {
      cli.stop();
    }
  });

  it('is synchronous with LB_TASKS=off', async () => {
    const cli = start({ LB_TASKS: 'off' });
    try {
      expect((await cli.rpc('tools/call', SCAN)).result.resultType).toBe('complete');
    } finally {
      cli.stop();
    }
  });
});
