// SPDX-License-Identifier: Apache-2.0
// End to end: the CLI as a child process, driven by the MCP client SDK over stdio, against the fake upstream behind
// a local HTTP server. Also checks that stdout carries only MCP frames and that the key never reaches stderr.
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FakeCollector } from '../../../packages/core/test/harness/fake-collector.ts';
import {
  FAKE_API_KEY,
  FAKE_ENVIRONMENT_ID,
  FakeLiveSearch,
} from '../../../packages/core/test/harness/index.ts';
import { type FakeHttpServer, serveCollector, serveFake } from './fake-server.ts';

const ENTRY = fileURLToPath(new URL('../src/index.ts', import.meta.url));
const fake = new FakeLiveSearch();
let server: FakeHttpServer;
let endpoint = '';

beforeAll(async () => {
  server = await serveFake(fake);
  endpoint = server.endpoint;
});

afterAll(() => server.close());

describe('stdio', () => {
  it('serves the catalogue and answers a search', async () => {
    let stderr = '';
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ['--conditions=source', ENTRY],
      env: {
        PATH: process.env['PATH'] ?? '',
        LB_ENVIRONMENT_ID: FAKE_ENVIRONMENT_ID,
        LB_API_KEY: FAKE_API_KEY,
        LB_TEST_ENDPOINT: endpoint,
      },
      stderr: 'pipe',
    });
    transport.stderr?.on('data', (d: Buffer) => {
      stderr += d.toString();
    });
    const client = new Client({ name: 'e2e', version: '0.0.0' });
    await client.connect(transport);
    const tools = await client.listTools();
    expect(tools.tools.length).toBe(13);
    const r = (await client.callTool({ name: 'search_products', arguments: { phrase: 'tent' } })) as {
      content: Array<{ text: string }>;
    };
    expect(r.content[0]?.text).toMatch(/2 product\(s\) match/);
    await client.close();
    expect(stderr).toContain('LB_TEST_ENDPOINT is set');
    expect(stderr).not.toContain(FAKE_API_KEY);
  });

  it('sends telemetry when LB_OTLP_ENDPOINT is set, flushed when stdin closes; OTEL_* alone sends nothing', async () => {
    const collector = new FakeCollector();
    const otlp = await serveCollector(collector);
    const session = async (extra: Record<string, string>): Promise<string> => {
      let stderr = '';
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: ['--conditions=source', ENTRY],
        env: {
          PATH: process.env['PATH'] ?? '',
          LB_ENVIRONMENT_ID: FAKE_ENVIRONMENT_ID,
          LB_API_KEY: FAKE_API_KEY,
          LB_TEST_ENDPOINT: endpoint,
          ...extra,
        },
        stderr: 'pipe',
      });
      transport.stderr?.on('data', (d: Buffer) => {
        stderr += d.toString();
      });
      const client = new Client({ name: 'e2e', version: '0.0.0' });
      await client.connect(transport);
      await client.callTool({ name: 'search_products', arguments: { phrase: 'tent' } });
      await client.close();
      return stderr;
    };
    try {
      await session({ OTEL_EXPORTER_OTLP_ENDPOINT: otlp.endpoint });
      expect(collector.requests).toEqual([]);
      const stderr = await session({ LB_OTLP_ENDPOINT: otlp.endpoint });
      await expect.poll(() => collector.total('lb.tool.calls'), { timeout: 5_000 }).toBe(1);
      await expect.poll(() => collector.spans().length, { timeout: 5_000 }).toBe(2);
      expect(collector.text()).not.toContain(FAKE_API_KEY);
      expect(collector.text()).not.toContain('tent');
      expect(stderr).not.toContain('telemetry export failed');
    } finally {
      await otlp.close();
    }
  }, 30_000);

  it('serves only the setup tool when unconfigured', async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ['--conditions=source', ENTRY],
      env: { PATH: process.env['PATH'] ?? '' },
      stderr: 'ignore',
    });
    const client = new Client({ name: 'e2e', version: '0.0.0' });
    await client.connect(transport);
    const tools = await client.listTools();
    expect(tools.tools.map((t) => t.name)).toEqual(['whoami']);
    const r = (await client.callTool({ name: 'whoami', arguments: {} })) as {
      content: Array<{ text: string }>;
      isError?: boolean;
    };
    expect(r.isError).toBe(true);
    expect(r.content[0]?.text).toMatch(/^LB_CONFIG_MISSING/);
    await client.close();
  });

  it('explains what is missing when the data space id is set but the key is empty', async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ['--conditions=source', ENTRY],
      env: { PATH: process.env['PATH'] ?? '', LB_ENVIRONMENT_ID: FAKE_ENVIRONMENT_ID, LB_API_KEY: '' },
      stderr: 'ignore',
    });
    const client = new Client({ name: 'e2e', version: '0.0.0' });
    await client.connect(transport);
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual(['whoami']);
    const r = (await client.callTool({ name: 'whoami', arguments: {} })) as {
      content: Array<{ text: string }>;
      isError?: boolean;
    };
    expect(r.isError).toBe(true);
    expect(r.content[0]?.text).toMatch(/^LB_CONFIG_MISSING/);
    expect(r.content[0]?.text).toContain('Missing: LB_API_KEY');
    await client.close();
  });
});
