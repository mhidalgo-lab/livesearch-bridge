// SPDX-License-Identifier: Apache-2.0
import type { ToolAnnotations } from '@modelcontextprotocol/server';
import type { z } from 'zod';
import type { ToolContext } from './context.ts';

/**
 * Tool classification (docs/dev/tool-conventions.md). `write` adds something, `destructive` changes or removes what is
 * there. Both are made by `defineWriteTool` only and live in the `writes` group (ADR-0021).
 */
export type ToolKind = 'read' | 'write' | 'destructive';

/** Catalogue groups. */
export const TOOL_GROUPS = ['core', 'search', 'catalog', 'diagnostics', 'admin', 'writes'] as const;
export type ToolGroup = (typeof TOOL_GROUPS)[number];

/** Groups served unless configuration turns them off; `admin` and `writes` are opt-in. */
export const DEFAULT_GROUPS: readonly ToolGroup[] = Object.freeze([
  'core',
  'search',
  'catalog',
  'diagnostics',
]);

export type InputSchema = z.ZodObject<z.ZodRawShape>;

/** What a handler returns; the server turns it into an MCP `CallToolResult`. */
export interface ToolOutput<O = unknown> {
  /** Summary and data blocks; upstream text inside them is enveloped by `shapeResult`. */
  readonly text: string;
  /** Structured result (`structuredContent`). */
  readonly structured?: O;
  /** `_meta["livesearch-bridge/result"]`. */
  readonly meta?: Record<string, unknown>;
  /**
   * Ask the person behind the client to approve a stored change (ADR-0021). Set by the write pipeline only; the
   * server turns it into an input request, and `text` is then not sent.
   */
  readonly approval?: ApprovalRequest;
}

export interface ApprovalRequest {
  /** The whole change in plain text, for the person. */
  readonly message: string;
  /** Names the change and proves the request came from this server; echoed by the client. */
  readonly state: string;
}

export interface ToolDefinition<I extends InputSchema = InputSchema, O = unknown> {
  /** `snake_case`, unique, stable: renaming a released tool is a breaking change. */
  readonly name: string;
  readonly title: string;
  /** Written for agents (tool conventions, "Descriptions"). */
  readonly description: string;
  readonly kind: ToolKind;
  readonly group: ToolGroup;
  /** Worst-case upstream requests per call, retries excluded (each retry spends the call budget too). */
  readonly cost: number;
  /** A host feature the tool needs: it is offered only by a host that has it (ADR-0022). */
  readonly requires?: 'monitors';
  readonly inputSchema: I;
  /** Runs long enough to be offered as an MCP task to a client that supports it (ADR-0025). Read tools only. */
  readonly task?: boolean;
  /** Its structured result can be drawn by the MCP Apps view (ADR-0025). */
  readonly view?: boolean;
  /** Open output schema (extra properties allowed, ADR-0008). */
  readonly outputSchema?: z.ZodType<O>;
  readonly handler: (input: z.infer<I>, ctx: ToolContext) => Promise<ToolOutput<O>>;
}

/** Identity helper that keeps input types inferred at the definition site. */
export function defineTool<I extends InputSchema, O = unknown>(
  def: ToolDefinition<I, O>,
): ToolDefinition<I, O> {
  return def;
}

/**
 * MCP annotations derived from the kind, never written by hand. Every tool reaches Adobe, so `openWorldHint` is true.
 * Annotations are hints most clients ignore: safety never depends on them.
 */
export function annotationsFor(def: Pick<ToolDefinition, 'kind' | 'title'>): ToolAnnotations {
  return {
    title: def.title,
    readOnlyHint: def.kind === 'read',
    destructiveHint: def.kind === 'destructive',
    idempotentHint: def.kind === 'read',
    openWorldHint: true,
  };
}
