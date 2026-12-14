// SPDX-License-Identifier: Apache-2.0
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { buildMcpServer, CORE_TOOLS, type ToolContext } from '../src/index.ts';
import { FakeLiveSearch, type TestContextOptions, testContext } from './harness/index.ts';

export interface Connected {
  readonly client: Client;
  readonly fake: FakeLiveSearch;
  /** Contexts handed to tool calls, newest last. */
  readonly contexts: ToolContext[];
  call(name: string, args?: Record<string, unknown>): Promise<CallResult>;
}

export interface CallResult {
  readonly isError: boolean;
  readonly text: string;
  readonly structured: Record<string, unknown> | undefined;
  readonly meta: Record<string, unknown> | undefined;
}

export async function connect(
  fake: FakeLiveSearch = new FakeLiveSearch(),
  scopes?: TestContextOptions['scopes'],
): Promise<Connected> {
  const contexts: ToolContext[] = [];
  const server = buildMcpServer({
    tools: CORE_TOOLS,
    contextFor: () => {
      const ctx = testContext({ fetch: fake.fetch, ...(scopes ? { scopes } : {}) });
      contexts.push(ctx);
      return ctx;
    },
  });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: 'test', version: '0.0.0' });
  await client.connect(clientSide);
  return {
    client,
    fake,
    contexts,
    async call(name, args = {}) {
      const r = (await client.callTool({ name, arguments: args })) as {
        isError?: boolean;
        content: Array<{ type: string; text?: string }>;
        structuredContent?: Record<string, unknown>;
        _meta?: Record<string, unknown>;
      };
      return {
        isError: r.isError === true,
        text: r.content.map((c) => c.text ?? '').join('\n'),
        structured: r.structuredContent,
        meta: r._meta,
      };
    },
  };
}
