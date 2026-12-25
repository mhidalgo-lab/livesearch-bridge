// SPDX-License-Identifier: Apache-2.0
import { z } from 'zod';
import {
  loadAttributeMetadata,
  SYSTEM_FILTER_ATTRIBUTES,
  SYSTEM_SORT_ATTRIBUTES,
} from '../../livesearch/filters.ts';
import { describeScope } from '../../livesearch/scope.ts';
import { ALL_ROWS_STRUCTURED, shapeResult } from '../../output/result.ts';
import { defineTool, type ToolDefinition } from '../../tool.ts';
import { formatArg, resolveScope, scopeArg } from '../common.ts';

const input = z.object({
  kind: z
    .enum(['all', 'filterable', 'sortable'])
    .default('all')
    .describe('Which list: attributes filterable in search, sortable, or both.'),
  contains: z.string().max(64).optional().describe('Keep attributes whose code or label contains this text.'),
  scope: scopeArg,
  format: formatArg,
});

export const listSearchAttributes: ToolDefinition = defineTool({
  name: 'list_search_attributes',
  title: 'List search attributes',
  description:
    'List the product attributes Live Search can filter and sort on for a scope (attribute metadata), with attribute codes, labels and whether each is numeric, filterable or sortable. Use it to answer "can I filter by material?", before filtering on a custom attribute, or when a filter or sort is refused. Use get_facets for the facets a search actually returns. Not paged.',
  kind: 'read',
  group: 'catalog',
  cost: 1,
  inputSchema: input,
  async handler(args, ctx) {
    const scope = resolveScope(ctx, args);
    const { metadata, cached } = await loadAttributeMetadata(ctx, scope);
    const needle = args.contains?.toLowerCase();
    const keep = (a: { attribute: string; label: string }) =>
      needle === undefined ||
      a.attribute.toLowerCase().includes(needle) ||
      a.label.toLowerCase().includes(needle);
    const rows = [
      ...(args.kind === 'sortable'
        ? []
        : metadata.filterable.filter(keep).map((a) => ({ ...a, use: 'filter' }))),
      ...(args.kind === 'filterable'
        ? []
        : metadata.sortable.filter(keep).map((a) => ({ ...a, use: 'sort' }))),
    ];
    const notes = [
      `Always accepted besides these: filters on ${SYSTEM_FILTER_ATTRIBUTES.join(', ')}; sort by ${SYSTEM_SORT_ATTRIBUTES.join(', ')}.`,
    ];
    if (cached) notes.push('From the attribute cache (refreshed every 10 minutes).');
    return shapeResult(ctx, {
      summary: `${metadata.filterable.length} filterable and ${metadata.sortable.length} sortable attribute(s) in scope "${scope.name}"; ${rows.length} shown.`,
      notes,
      format: args.format,
      blocks: [
        {
          source: 'attribute metadata',
          rows,
          columns: ['use', 'attribute', 'label', 'numeric'],
          cutHint: ALL_ROWS_STRUCTURED,
        },
      ],
      structured: { scope: describeScope(scope), items: rows },
    });
  },
});
