// SPDX-License-Identifier: Apache-2.0
import type { ToolAnnotations } from '@modelcontextprotocol/server';
import type { z } from 'zod';
import type { ToolContext } from './context.ts';

/**
 * Tool classification (docs/dev/tool-conventions.md): v1 registers `read` tools only (ADR-0010). `write` and
 * `destructive` exist so the registry can refuse them until the write pipeline is built.
 */
export type ToolKind = 'read' | 'write' | 'destructive';

/** Catalogue groups. `admin` and `writes` are reserved and empty in v1 (docs/ROADMAP.md). */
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
  readonly inputSchema: I;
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
