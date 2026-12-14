// SPDX-License-Identifier: Apache-2.0
// Argument completion (P2-13): suggestions for prompt and resource-template arguments. Values come from configuration
// (scope names, customer groups) or from caches that earlier calls filled (attribute codes, category paths): a
// completion never makes an upstream request, so a cold cache suggests nothing. Completion values are shown to a
// person in a picker, not put into agent text; they are still cleaned and capped, and a value that could not be a
// valid argument is dropped.
import { freezeContext, type ToolContext } from './context.ts';
import { CATEGORY_PATH_RE, peekCategoryTree } from './livesearch/categories.ts';
import { ATTRIBUTE_RE, peekAttributeMetadata } from './livesearch/filters.ts';
import { isCustomerGroup, type StoreScope, withCustomerGroup } from './livesearch/scope.ts';
import type { CompletionKind } from './prompts.ts';

/** Values returned per completion (the protocol's maximum). One more is read, so the client can be told there is more. */
export const MAX_COMPLETIONS = 100;
/** Longer values are dropped, not cut: a cut value would be a wrong suggestion. */
export const MAX_COMPLETION_CHARS = 128;

const isControl = (code: number): boolean =>
  code <= 0x1f || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029;

/** A suggestion safe to show in a picker: control characters removed, trimmed; `undefined` when empty or too long. */
export function cleanCompletion(value: string): string | undefined {
  const clean = Array.from(value)
    .filter((ch) => !isControl(ch.codePointAt(0) ?? 0))
    .join('')
    .trim();
  return clean === '' || clean.length > MAX_COMPLETION_CHARS ? undefined : clean;
}

/** Candidates starting with what was typed (case-insensitive), cleaned, unique, in order, at most MAX_COMPLETIONS + 1. */
export function completeFrom(candidates: Iterable<string>, typed: string): string[] {
  const needle = typed.trim().toLowerCase();
  const seen = new Set<string>();
  const out: string[] = [];
  for (const candidate of candidates) {
    const value = cleanCompletion(candidate);
    if (value === undefined || seen.has(value)) continue;
    if (needle !== '' && !value.toLowerCase().startsWith(needle)) continue;
    seen.add(value);
    out.push(value);
    if (out.length > MAX_COMPLETIONS) break;
  }
  return out;
}

export type Completer = (
  value: string,
  context?: { arguments?: Record<string, string> },
) => Promise<string[]>;

/**
 * One completer per kind. `contextFor` is the host's per-call context factory (so completion sees the scopes and the
 * shared response cache); the scope and customer group already chosen in the same prompt or URI narrow the cache read.
 */
export function createCompleters(
  contextFor: () => ToolContext,
  granted: readonly string[],
): Record<CompletionKind, Completer> {
  const ctxOf = (): ToolContext => freezeContext({ ...contextFor(), grantedTools: granted });
  /** The scope the other arguments point at; `undefined` when they name one that does not exist. */
  const scopeOf = (ctx: ToolContext, args: Record<string, string> | undefined): StoreScope | undefined => {
    try {
      // The compare prompt names its first target scope_a / customer_group_a: complete against that one.
      const base = ctx.scopes.get(args?.['scope'] ?? args?.['scope_a']);
      const group = args?.['customer_group'] ?? args?.['customer_group_a'];
      return withCustomerGroup(base, group !== undefined && isCustomerGroup(group) ? group : undefined);
    } catch {
      return undefined;
    }
  };
  return {
    scope: async (value) => completeFrom(ctxOf().scopes.names(), value),
    customer_group: async (value) => {
      const ctx = ctxOf();
      const groups = ctx.scopes
        .names()
        .map((n) => ctx.scopes.get(n))
        .flatMap((s) => (s.api === 'optimizer' ? [] : [s.customerGroup]));
      return completeFrom(groups, value);
    },
    attribute: async (value, context) => {
      const ctx = ctxOf();
      const scope = scopeOf(ctx, context?.arguments);
      const metadata =
        scope === undefined ? undefined : await peekAttributeMetadata(ctx, scope).catch(() => undefined);
      if (metadata === undefined) return [];
      const codes = [...metadata.filterable, ...metadata.sortable]
        .map((a) => a.attribute)
        .filter((code) => ATTRIBUTE_RE.test(code));
      return completeFrom(codes, value);
    },
    category_path: async (value, context) => {
      const ctx = ctxOf();
      const scope = scopeOf(ctx, context?.arguments);
      const tree =
        scope === undefined ? undefined : await peekCategoryTree(ctx, scope).catch(() => undefined);
      if (tree === undefined) return [];
      return completeFrom(
        tree.nodes.map((n) => n.path).filter((path) => path !== '' && CATEGORY_PATH_RE.test(path)),
        value,
      );
    },
  };
}
