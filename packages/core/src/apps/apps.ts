// SPDX-License-Identifier: Apache-2.0
// MCP Apps (ADR-0025; extension `io.modelcontextprotocol/ui`, specification 2026-01-26). Only a client that declares it
// can render the view's mime type sees `_meta.ui.resourceUri` on a tool; every other client's `tools/list` and
// `resources/list` are unchanged. The view is not listed as a resource: a host reads it by the URI on the tool.
import {
  CLIENT_CAPABILITIES_META_KEY,
  type McpServer,
  type ServerContext,
} from '@modelcontextprotocol/server';
import { VIEW_HTML } from './view.ts';

export const UI_EXTENSION: string = 'io.modelcontextprotocol/ui';
export const VIEW_MIME_TYPE: string = 'text/html;profile=mcp-app';
export const VIEW_URI: string = 'ui://livesearch-bridge/results.html';

/** The request's own capabilities on the current protocol, the connection's on the older one. */
function rendersViews(server: McpServer, ctx: ServerContext): boolean {
  const envelope = ctx.mcpReq.envelope as Record<string, unknown> | undefined;
  const declared = (envelope?.[CLIENT_CAPABILITIES_META_KEY] ?? server.server.getClientCapabilities()) as
    | { extensions?: Record<string, { mimeTypes?: unknown }> }
    | undefined;
  const mimeTypes = declared?.extensions?.[UI_EXTENSION]?.mimeTypes;
  return Array.isArray(mimeTypes) && mimeTypes.includes(VIEW_MIME_TYPE);
}

/** Adds the view to a server: `views` names the registered tools whose results it draws. */
export function registerViews(server: McpServer, views: ReadonlySet<string>): void {
  server.server.use('tools/list', async (request, ctx, next) => {
    const result = await next(request, ctx);
    if (!rendersViews(server, ctx)) return result;
    const listed = result as unknown as { tools: Array<{ name: string; _meta?: object }> };
    return {
      ...listed,
      tools: listed.tools.map((t) =>
        views.has(t.name) ? { ...t, _meta: { ...t._meta, ui: { resourceUri: VIEW_URI } } } : t,
      ),
    } as unknown as typeof result;
  });
  // The document is a constant of ours and holds no data, so reading it needs no declared capability (a stateless
  // request of the older protocol carries none).
  server.server.use('resources/read', async (request, ctx, next) => {
    const uri = (request.params as { uri?: unknown } | undefined)?.uri;
    if (uri !== VIEW_URI) return next(request, ctx);
    return {
      // No `csp` and no `permissions`: the host then applies its restrictive default (no origin allowed).
      contents: [
        { uri: VIEW_URI, mimeType: VIEW_MIME_TYPE, text: VIEW_HTML, _meta: { ui: { prefersBorder: true } } },
      ],
    } as unknown as Awaited<ReturnType<typeof next>>;
  });
}
