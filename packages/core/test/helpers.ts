// SPDX-License-Identifier: Apache-2.0
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import {
  buildMcpServer,
  CORE_TOOLS,
  type MonitorHost,
  type ResponseCache,
  type ToolContext,
  type ToolDefinition,
  type WriteHost,
} from '../src/index.ts';
import { FakeLiveSearch, type TestContextOptions, testContext } from './harness/index.ts';

export interface ConnectOptions {
  /** Shared by every call of this connection, like a host's; default: no cache. */
  readonly responseCache?: ResponseCache;
  /** Scopes instead of the default and wholesale test scopes. */
  readonly scopes?: TestContextOptions['scopes'];
  /** Tools to grant instead of CORE_TOOLS. */
  readonly tools?: readonly ToolDefinition[];
  /** Allows writes (ADR-0021). */
  readonly writes?: WriteHost;
  readonly monitors?: MonitorHost;
  /** Answers an approval prompt; without it the client declares no elicitation. */
  readonly onApproval?: (message: string) => Record<string, unknown>;
}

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
  options: ConnectOptions = {},
): Promise<Connected> {
  const contexts: ToolContext[] = [];
  const server = buildMcpServer({
    tools: options.tools ?? CORE_TOOLS,
    contextFor: () => {
      const ctx = testContext({
        fetch: fake.fetch,
        ...(options.scopes ? { scopes: options.scopes } : {}),
        ...(options.responseCache === undefined ? {} : { responseCache: options.responseCache }),
        ...(options.writes === undefined ? {} : { writes: options.writes }),
        ...(options.monitors === undefined ? {} : { monitors: options.monitors }),
      });
      contexts.push(ctx);
      return ctx;
    },
  });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const { onApproval } = options;
  const client = new Client(
    { name: 'test', version: '0.0.0' },
    onApproval === undefined ? {} : { capabilities: { elicitation: { form: {} } } },
  );
  if (onApproval !== undefined)
    client.setRequestHandler('elicitation/create', (async (request: { params: { message: string } }) =>
      onApproval(request.params.message)) as never);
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
