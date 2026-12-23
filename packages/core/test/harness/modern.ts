// SPDX-License-Identifier: Apache-2.0
// One 2026-07-28 request as it goes over HTTP, with the capabilities the client declares for it.

export const TASKS_CAPABILITY: Record<string, unknown> = {
  extensions: { 'io.modelcontextprotocol/tasks': {} },
};
export const UI_CAPABILITY: Record<string, unknown> = {
  extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } },
};

export interface RpcAnswer {
  // biome-ignore lint/suspicious/noExplicitAny: tests read many result shapes.
  readonly result?: any;
  readonly error?: { code: number; message: string };
}

export type ModernRpc = (
  method: string,
  params: Record<string, unknown>,
  capabilities: Record<string, unknown>,
) => Promise<RpcAnswer>;

export function modernRequest(
  url: string,
  method: string,
  params: Record<string, unknown>,
  capabilities: Record<string, unknown>,
  headers: Record<string, string> = {},
): Request {
  const name = params['name'] ?? params['taskId'] ?? params['uri'];
  return new Request(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2026-07-28',
      'mcp-method': method,
      ...(typeof name === 'string' ? { 'mcp-name': name } : {}),
      ...headers,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method,
      params: {
        ...params,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientInfo': { name: 'test', version: '0' },
          'io.modelcontextprotocol/clientCapabilities': capabilities,
        },
      },
    }),
  });
}

/** The JSON-RPC message of a JSON or event-stream answer. */
export async function rpcAnswer(response: Response): Promise<RpcAnswer> {
  const raw = await response.text();
  const data = raw
    .split('\n')
    .filter((l) => l.startsWith('data:'))
    .map((l) => l.slice(5).trim());
  return JSON.parse(data.at(-1) ?? raw) as RpcAnswer;
}

export function modernRpc(fetch: (request: Request) => Promise<Response>): ModernRpc {
  return async (method, params, capabilities) =>
    rpcAnswer(await fetch(modernRequest('http://localhost/mcp', method, params, capabilities)));
}
