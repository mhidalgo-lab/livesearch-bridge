// SPDX-License-Identifier: Apache-2.0
import { z } from 'zod';
import { ErrorCode, isLbError } from '../../errors.ts';
import { ATTRIBUTE_RE } from '../../livesearch/filters.ts';
import { describeScope, requireAdminScope } from '../../livesearch/scope.ts';
import { ALL_ROWS_STRUCTURED, shapeResult } from '../../output/result.ts';
import { defineTool, type ToolDefinition } from '../../tool.ts';
import { formatArg, resolveScope, scopeArg } from '../common.ts';
import {
  type AttributeFlags,
  FACET_MAX_PAGES,
  type FacetConfig,
  readAttributeFlags,
  readFacetConfig,
} from './facet-config.ts';
import { adminPageLinks, linksField } from './links.ts';

const input = z.object({
  attribute: z
    .string()
    .regex(ATTRIBUTE_RE, 'an attribute code: letters, digits, _ or .')
    .optional()
    .describe('Attribute code of one facet to look at, e.g. color. Default: every facet.'),
  include_unfaceted: z
    .boolean()
    .default(true)
    .describe('Also list attributes that are filterable in search but have no facet. Default true.'),
  scope: scopeArg,
  format: formatArg,
});

/** What is wrong with a facet, judged against the attribute metadata; "ok" when nothing is found. */
function finding(facet: FacetConfig, byCode: ReadonlyMap<string, AttributeFlags> | undefined): string {
  if (byCode === undefined) return 'not compared (attribute metadata unavailable)';
  const meta = byCode.get(facet.attribute);
  if (meta === undefined) return 'attribute unknown to the admin: the facet cannot return values';
  if (meta.deleted) return 'attribute is deleted: the facet cannot return values';
  if (!meta.filterableInSearch)
    return 'attribute is not filterable in search: the facet cannot return values';
  return 'ok';
}

export const getFacetConfig: ToolDefinition = defineTool({
  name: 'get_facet_config',
  title: 'Get facet configuration',
  description:
    'Read the facets configured in the Live Search admin for a scope: attribute, title, display mode, position, bucket limit, sort and aggregation, compared with attribute metadata. Flags facets on attributes that are not filterable in search, deleted or unknown, and lists filterable attributes that have no facet. Use get_facets for the buckets a search returns now and diagnose_facet for one missing facet. Needs the admin group and an admin credential on the scope. Not paged.',
  kind: 'read',
  group: 'admin',
  // Paged surface: up to FACET_MAX_PAGES requests; legacy fallback: 1 (only when the paged surface is empty); metadata: 1.
  cost: FACET_MAX_PAGES + 1,
  inputSchema: input,
  async handler(args, ctx) {
    const scope = resolveScope(ctx, args);
    requireAdminScope(scope, 'get_facet_config');
    const config = await readFacetConfig(ctx, scope);

    let flags: AttributeFlags[] | undefined;
    let metadataError: string | undefined;
    try {
      flags = await readAttributeFlags(ctx, scope);
    } catch (error) {
      if (isLbError(error) && error.code === ErrorCode.BudgetExhausted) throw error;
      metadataError = isLbError(error) ? error.code : ErrorCode.Internal;
    }
    const byCode = flags === undefined ? undefined : new Map(flags.map((f) => [f.attribute, f]));

    const wanted = args.attribute;
    const ordered = config.facets
      .filter((f) => wanted === undefined || f.attribute === wanted)
      .sort(
        (a, b) =>
          (a.position ?? Number.MAX_SAFE_INTEGER) - (b.position ?? Number.MAX_SAFE_INTEGER) ||
          a.attribute.localeCompare(b.attribute),
      );
    const items = ordered.map((f) => ({ ...f, finding: finding(f, byCode) }));
    const problems = items.filter((i) => i.finding !== 'ok' && !i.finding.startsWith('not compared'));

    const facetCodes = new Set(config.facets.map((f) => f.attribute));
    const unfaceted =
      args.include_unfaceted && flags !== undefined
        ? flags
            .filter(
              (a) =>
                a.filterableInSearch &&
                !a.deleted &&
                !facetCodes.has(a.attribute) &&
                (!wanted || a.attribute === wanted),
            )
            .map((a) => ({ attribute: a.attribute, label: a.label, dataType: a.dataType }))
        : [];

    const notes: string[] = [];
    if (config.surface === 'paged') {
      notes.push(
        "Source: the paged facet configuration of the admin API (facetConfigurationsCS) for this scope's store view. Which surface the admin UI writes today is not confirmed.",
      );
    } else if (config.surface === 'legacy') {
      notes.push(
        "Source: the legacy facet configuration (facetsConfiguration); the paged surface held nothing for this scope's store view.",
      );
    } else {
      notes.push(
        'Neither facet surface holds a configuration for this store view (paged and legacy both empty). Without one, the storefront returns no admin-configured facets.',
      );
    }
    if (!config.complete) {
      notes.push(
        `Only the first ${config.facets.length} of ${config.totalCount ?? 'more'} facets were read (${FACET_MAX_PAGES} pages); the rest are not shown or compared.`,
      );
    }
    if (wanted !== undefined && ordered.length === 0) {
      notes.push(
        config.complete
          ? 'No facet is configured for the attribute asked about.'
          : 'The attribute was not among the facets read.',
      );
    }
    if (metadataError !== undefined) {
      notes.push(
        `Attribute metadata could not be read (${metadataError}), so facets were not compared with it.`,
      );
    } else if (args.include_unfaceted && unfaceted.length > 0) {
      notes.push(
        'Attributes filterable in search without a facet are not an error: only configure a facet where shoppers need one.',
      );
    }
    const links = adminPageLinks(scope, ['facets']);
    notes.push(...links.notes);
    notes.push(
      'Position and display mode are shown as the service gives them. Configuration is read live, not cached.',
    );

    return shapeResult(ctx, {
      summary: `${items.length} facet(s) configured in scope "${scope.name}" (${config.surface === 'none' ? 'no source' : `${config.surface} surface`}); ${problems.length} on an attribute that cannot be faceted; ${unfaceted.length} filterable attribute(s) without a facet.`,
      notes,
      format: args.format,
      blocks: [
        {
          source: 'facets',
          rows: items,
          columns: [
            'position',
            'attribute',
            'title',
            'display',
            'aggregation',
            'sort',
            'maxValues',
            'match',
            'finding',
          ],
          cutHint: ALL_ROWS_STRUCTURED,
        },
        {
          source: 'filterable attributes without a facet',
          rows: unfaceted,
          columns: ['attribute', 'label', 'dataType'],
          cutHint: ALL_ROWS_STRUCTURED,
        },
      ],
      structured: {
        scope: describeScope(scope),
        surface: config.surface,
        complete: config.complete,
        totalCount: config.totalCount ?? items.length,
        items,
        problemCount: problems.length,
        unfaceted,
        ...linksField(links.structured),
      },
    });
  },
});
