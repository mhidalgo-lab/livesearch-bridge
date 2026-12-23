// SPDX-License-Identifier: Apache-2.0
// MCP Apps (ADR-0025): only a client that declares it can render the view sees it. The view in a real browser is
// e2e/specs/mcp-app.spec.ts.
import { Client } from '@modelcontextprotocol/client';
import { createMcpHandler, InMemoryTransport } from '@modelcontextprotocol/server';
import { describe, expect, it } from 'vitest';
import {
  buildMcpServer,
  CORE_TOOLS,
  VIEW_CSP,
  VIEW_HTML,
  VIEW_MIME_TYPE,
  VIEW_SCRIPT,
  VIEW_SCRIPT_HASH,
  VIEW_STYLE,
  VIEW_STYLE_HASH,
  VIEW_URI,
} from '../src/index.ts';
import { FakeLiveSearch, testContext } from './harness/index.ts';
import { modernRpc, UI_CAPABILITY } from './harness/modern.ts';

const WITH_VIEW = ['check_search_queries', 'compare_search_scopes', 'get_facets'];

function server(apps: boolean) {
  const fake = new FakeLiveSearch();
  const handler = createMcpHandler(
    () => buildMcpServer({ tools: CORE_TOOLS, contextFor: () => testContext({ fetch: fake.fetch }), apps }),
    { legacy: 'stateless' },
  );
  return modernRpc((request) => handler.fetch(request));
}

const viewed = (tools: Array<{ name: string; _meta?: { ui?: { resourceUri?: string } } }>) =>
  tools
    .filter((t) => t._meta?.ui?.resourceUri === VIEW_URI)
    .map((t) => t.name)
    .sort();

describe('MCP Apps', () => {
  it('links the view to its tools only for a client that declares it', async () => {
    const on = server(true);
    const off = server(false);
    const plain = (await on('tools/list', {}, {})).result;
    expect(plain.tools).toEqual((await off('tools/list', {}, {})).result.tools);
    expect(JSON.stringify(plain.tools)).not.toContain('ui://');
    expect(viewed((await on('tools/list', {}, UI_CAPABILITY)).result.tools)).toEqual(WITH_VIEW);
    expect(viewed((await off('tools/list', {}, UI_CAPABILITY)).result.tools)).toEqual([]);
    const wrongType = { extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html'] } } };
    expect(viewed((await on('tools/list', {}, wrongType)).result.tools)).toEqual([]);
    // What a capable client pays in tools/list.
    const bytes = JSON.stringify((await on('tools/list', {}, UI_CAPABILITY)).result.tools).length;
    expect(bytes - JSON.stringify(plain.tools).length).toBeLessThan(300);
  });

  it('serves the view by URI without listing it', async () => {
    const on = server(true);
    const read = (await on('resources/read', { uri: VIEW_URI }, UI_CAPABILITY)).result;
    expect(read.contents).toEqual([
      { uri: VIEW_URI, mimeType: VIEW_MIME_TYPE, text: VIEW_HTML, _meta: { ui: { prefersBorder: true } } },
    ]);
    expect(JSON.stringify((await on('resources/list', {}, UI_CAPABILITY)).result)).not.toContain('ui://');
    expect((await server(false)('resources/read', { uri: VIEW_URI }, UI_CAPABILITY)).error).toBeDefined();
    // Other resources are still the SDK's.
    const other = await on('resources/read', { uri: 'livesearch://nope' }, UI_CAPABILITY);
    expect(other.error).toBeDefined();
  });

  it('reads the capability of an older connection from initialize', async () => {
    const instance = buildMcpServer({
      tools: CORE_TOOLS,
      contextFor: () => testContext({ fetch: new FakeLiveSearch().fetch }),
      apps: true,
    });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test', version: '0' }, { capabilities: UI_CAPABILITY });
    await instance.connect(serverSide);
    await client.connect(clientSide);
    const listed = (await client.listTools()).tools as unknown as Parameters<typeof viewed>[0];
    expect(viewed(listed)).toEqual(WITH_VIEW);
    await client.close();
  });

  it('is one self-contained document whose CSP allows only its own blocks', async () => {
    const sha = async (s: string) => {
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
      return `sha256-${btoa(String.fromCharCode(...new Uint8Array(digest)))}`;
    };
    expect(VIEW_SCRIPT_HASH).toBe(await sha(VIEW_SCRIPT));
    expect(VIEW_STYLE_HASH).toBe(await sha(VIEW_STYLE));
    expect(VIEW_CSP).toContain("default-src 'none'");
    expect(VIEW_CSP).not.toContain('unsafe');
    expect(VIEW_HTML).not.toMatch(/https?:|\/\/[a-z]|<link|<img|<iframe|src=|@import|url\(/i);
    expect(VIEW_SCRIPT).not.toMatch(
      /innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|Function\(|fetch\(|XMLHttpRequest|WebSocket|localStorage/,
    );
    expect(VIEW_HTML.length).toBeLessThan(9_000);
  });
});
