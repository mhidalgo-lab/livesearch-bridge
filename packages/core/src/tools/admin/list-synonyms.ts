// SPDX-License-Identifier: Apache-2.0
import { z } from 'zod';
import { queryAdmin } from '../../graphql/admin-client.ts';
import { defineDocument } from '../../graphql/document.ts';
import { describeScope, requireAdminScope, scopeFingerprint } from '../../livesearch/scope.ts';
import { shapeResult } from '../../output/result.ts';
import { bindingHash, decodeCursor, encodeCursor } from '../../paging.ts';
import { defineTool, type ToolDefinition } from '../../tool.ts';
import { cursorArg, formatArg, limitArg, resolveScope, scopeArg } from '../common.ts';
import { adminPageLinks, linksField, withAdminLink } from './links.ts';

interface SynonymsData {
  synonyms: {
    synonymsGroups: Array<{
      id: string;
      type: string | null;
      anchor: string | null;
      terms: string[] | null;
    }> | null;
  } | null;
}

/** The whole list for the store view in the scope headers: no arguments, no upstream paging (spike row 5). */
const SYNONYMS_DOCUMENT = defineDocument<SynonymsData, Record<string, never>>(
  'query LbAdminSynonyms { synonyms { synonymsGroups { id type anchor terms } } }',
  { api: 'admin' },
);

const input = z.object({
  term: z
    .string()
    .min(1)
    .max(128)
    .optional()
    .describe('Keep groups whose anchor or terms contain this text, ignoring case (e.g. "jacket").'),
  type: z
    .enum(['one_way', 'equivalent'])
    .optional()
    .describe(
      'one_way: searching the anchor also finds the terms. equivalent: every term finds every other. Default: both.',
    ),
  scope: scopeArg,
  limit: limitArg(100, 20),
  cursor: cursorArg,
  format: formatArg,
});

/** A group with an anchor is one_way (searching the anchor also finds the terms); without one, equivalent. */
const kindOf = (anchor: string | null): 'one_way' | 'equivalent' =>
  anchor !== null && anchor !== '' ? 'one_way' : 'equivalent';

const KNOWN_TYPES: ReadonlySet<string> = new Set(['ONE_WAY', 'EQUIVALENT']);

export const listSynonyms: ToolDefinition = defineTool({
  name: 'list_synonyms',
  title: 'List synonyms',
  description:
    'List the synonym groups configured in the Live Search admin for a scope: group id, one_way or equivalent, anchor and terms, optionally only groups containing a term. Use it to answer "is X a synonym of Y?" or why a phrase finds unexpected products; search_products shows the effect. Needs the admin group and an admin credential on the scope. Paged: pass nextCursor back as cursor.',
  kind: 'read',
  group: 'admin',
  // One `synonyms` request: the service returns the whole list; paging is ours.
  cost: 1,
  inputSchema: input,
  async handler(args, ctx) {
    const scope = resolveScope(ctx, args);
    requireAdminScope(scope, 'list_synonyms');
    const binding = bindingHash({
      tool: 'list_synonyms',
      scope: scopeFingerprint(scope),
      term: args.term?.toLowerCase() ?? null,
      type: args.type ?? null,
    });
    const paging =
      args.cursor === undefined ? { page: 1, size: args.limit } : decodeCursor(args.cursor, binding);
    const page = typeof paging.page === 'number' ? paging.page : 1;
    const size = Math.min(paging.size, ctx.limits.maxRows);

    const { data } = await queryAdmin(ctx, scope, SYNONYMS_DOCUMENT, {}, { cache: false });
    const groups = data.synonyms?.synonymsGroups ?? [];
    const needle = args.term?.toLowerCase();
    const matching = groups
      .map((g) => ({
        id: g.id,
        kind: kindOf(g.anchor),
        type: g.type ?? '',
        anchor: g.anchor ?? '',
        terms: g.terms ?? [],
      }))
      .filter(
        (g) =>
          (args.type === undefined || g.kind === args.type) &&
          (needle === undefined ||
            g.anchor.toLowerCase().includes(needle) ||
            g.terms.some((t) => t.toLowerCase().includes(needle))),
      );

    const start = (page - 1) * size;
    const items = matching.slice(start, start + size);
    const nextCursor = start + size < matching.length ? encodeCursor(page + 1, size, binding) : undefined;
    const rows = items.map((g) => ({ ...g, terms: g.terms.join(', ') }));

    const notes: string[] = [];
    if (groups.length === 0) {
      notes.push(
        'No synonym groups are configured for this store view. Synonyms are set per store view in the Live Search admin.',
      );
    } else if (matching.length === 0) {
      notes.push('No synonym group matches the filters.');
    }
    if (groups.some((g) => g.type !== null && !KNOWN_TYPES.has(g.type))) {
      notes.push(
        'Some groups have a type value this tool does not know; it is shown as the service gives it and the one_way or equivalent reading rests on the anchor alone.',
      );
    }
    const links = adminPageLinks(scope, ['synonyms']);
    notes.push(...links.notes);
    notes.push(
      'one_way means the group has an anchor: searching the anchor also finds the terms, not the other way round. equivalent has no anchor: every term finds every other.',
    );
    return shapeResult(ctx, {
      summary: `${groups.length} synonym group(s) in scope "${scope.name}"; ${matching.length} match; showing ${items.length} from row ${matching.length === 0 ? 0 : start + 1}.`,
      notes,
      format: args.format,
      blocks: [{ source: 'synonym groups', rows, columns: ['id', 'kind', 'type', 'anchor', 'terms'] }],
      structured: {
        scope: describeScope(scope),
        totalCount: matching.length,
        groupCount: groups.length,
        page,
        items,
        ...linksField(links.structured),
        ...(nextCursor === undefined ? {} : { nextCursor }),
      },
    });
  },
});
