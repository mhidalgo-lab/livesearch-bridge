// SPDX-License-Identifier: Apache-2.0
// Writes, wave 1 (P8-06): create, update and delete one synonym group.
import { z } from 'zod';
import { ErrorCode, LbError } from '../../errors.ts';
import type { ToolDefinition } from '../../tool.ts';
import { defineWriteTool } from '../../writes/define.ts';
import { readTarget } from '../../writes/state.ts';
import type { TargetState, WriteItem } from '../../writes/types.ts';
import { itemIdArg, newItemId, writeText } from './args.ts';

const TARGET = { kind: 'synonyms' } as const;
export const MAX_TERMS = 100;

const term = writeText(128);
const termsArg = (what: string) => z.array(term).max(MAX_TERMS).describe(what);
const typeArg = z
  .enum(['one_way', 'equivalent'])
  .describe(
    'one_way: searching the anchor also finds the terms, not the other way round. equivalent: every word finds every other.',
  );
const anchorArg = term.describe('The word people search for (one_way only), e.g. "jacket".');

const key = (t: string): string => t.normalize('NFC').toLowerCase().replace(/\s+/g, ' ').trim();
const invalid = (message: string, hint?: string) =>
  new LbError(ErrorCode.InputInvalid, message, hint === undefined ? {} : { hint });

function unique(terms: readonly string[]): string[] {
  const seen = new Set<string>();
  return terms.filter((t) => !seen.has(key(t)) && seen.add(key(t)));
}

/** The rules of a group, in our words. The anchor is never one of its own terms. */
function checkGroup(type: string, anchor: string, terms: readonly string[]): void {
  if (type === 'ONE_WAY' && anchor === '')
    throw invalid('A one_way group needs an anchor: the word people search for.');
  if (terms.length === 0) throw invalid('A synonym group needs at least one term.');
  if (terms.length > MAX_TERMS) throw invalid(`A synonym group can have at most ${MAX_TERMS} terms here.`);
  if (type === 'EQUIVALENT' && anchor === '' && terms.length < 2)
    throw invalid('An equivalent group needs at least two different words.');
  if (anchor !== '' && terms.some((t) => key(t) === key(anchor)))
    throw invalid('The anchor is also one of the terms; leave it out of the terms.');
}

function find(state: TargetState, id: string): WriteItem {
  const group = state.items.find((g) => g['id'] === id);
  if (group === undefined)
    throw new LbError(ErrorCode.NotFound, 'There is no synonym group with that id in this scope.', {
      hint: 'list_synonyms shows the ids.',
    });
  return group;
}

/** How many other groups already use one of these words; the words themselves are upstream text and stay out. */
function overlap(state: TargetState, id: string, words: readonly string[]): string[] {
  const mine = new Set(words.map(key));
  const others = state.items.filter(
    (g) =>
      g['id'] !== id &&
      [g['anchor'] as string, ...(g['terms'] as string[])].some((t) => t !== '' && mine.has(key(t))),
  );
  return others.length === 0
    ? []
    : [`${others.length} other synonym group(s) in this store view already use one of these words.`];
}

export const createSynonymGroup: ToolDefinition = defineWriteTool({
  name: 'create_synonym_group',
  title: 'Create a synonym group',
  description:
    'Propose a new Live Search synonym group for a scope, one_way or equivalent. A person must approve the exact change before anything is written; you cannot approve it, and it is live for shoppers once approved. Use dry_run to only preview. Check list_synonyms first: a word that is already in a group belongs in update_synonym_group. Not paged.',
  kind: 'write',
  planCost: 1,
  input: {
    type: typeArg,
    anchor: anchorArg.optional(),
    terms: termsArg('The synonyms, without the anchor, e.g. ["parka","anorak"].').min(1),
  },
  async plan(args, ctx, scope) {
    if (args.type === 'equivalent' && args.anchor !== undefined)
      throw invalid('anchor is only for one_way groups; put every word of an equivalent group in terms.');
    const type = args.type === 'one_way' ? 'ONE_WAY' : 'EQUIVALENT';
    const anchor = args.anchor ?? '';
    const terms = unique(args.terms);
    checkGroup(type, anchor, terms);
    const state = await readTarget(ctx, scope, TARGET);
    const id = newItemId(ctx);
    return {
      target: TARGET,
      itemId: id,
      before: null,
      after: { id, type, anchor, terms },
      baseHash: state.hash,
      live: true,
      warnings: overlap(state, id, [anchor, ...terms]),
    };
  },
});

export const updateSynonymGroup: ToolDefinition = defineWriteTool({
  name: 'update_synonym_group',
  title: 'Update a synonym group',
  description:
    'Propose a change to one existing synonym group: add or remove terms, or change its anchor or type. A person must approve the exact before and after; you cannot approve it, and it is live for shoppers once approved. Use dry_run to only preview. list_synonyms shows ids and current terms. Not paged.',
  kind: 'destructive',
  planCost: 1,
  input: {
    id: itemIdArg('synonym group'),
    add_terms: termsArg('Terms to add.').default([]),
    remove_terms: z
      .array(z.string().min(1).max(256))
      .max(MAX_TERMS)
      .default([])
      .describe('Terms to remove, as list_synonyms shows them (upper and lower case do not matter).'),
    type: typeArg.optional(),
    anchor: anchorArg.optional(),
  },
  async plan(args, ctx, scope) {
    const state = await readTarget(ctx, scope, TARGET);
    const before = find(state, args.id);
    const current = before['terms'] as string[];
    const missing = args.remove_terms.filter((t) => !current.some((c) => key(c) === key(t)));
    if (missing.length > 0)
      throw invalid(
        `${missing.length} of the terms to remove are not in this group.`,
        'list_synonyms shows the current terms.',
      );
    const gone = new Set(args.remove_terms.map(key));
    if (args.add_terms.some((t) => gone.has(key(t))))
      throw invalid('The same term is in add_terms and remove_terms.');
    const terms = unique([...current.filter((t) => !gone.has(key(t))), ...args.add_terms]);
    const type =
      args.type === undefined
        ? (before['type'] as string)
        : args.type === 'one_way'
          ? 'ONE_WAY'
          : 'EQUIVALENT';
    const anchor = args.anchor ?? (before['anchor'] as string);
    checkGroup(type, anchor, terms);
    return {
      target: TARGET,
      itemId: args.id,
      before,
      after: { ...before, type, anchor, terms },
      baseHash: state.hash,
      live: true,
      warnings: overlap(state, args.id, [...args.add_terms, ...(args.anchor === undefined ? [] : [anchor])]),
    };
  },
});

export const deleteSynonymGroup: ToolDefinition = defineWriteTool({
  name: 'delete_synonym_group',
  title: 'Delete a synonym group',
  description:
    'Propose deleting one whole synonym group by id. A person must approve it; you cannot, and it is live for shoppers once approved. To take out single words use update_synonym_group. Use dry_run to only preview. undo_change can propose bringing the group back. Not paged.',
  kind: 'destructive',
  planCost: 1,
  input: { id: itemIdArg('synonym group') },
  async plan(args, ctx, scope) {
    const state = await readTarget(ctx, scope, TARGET);
    return {
      target: TARGET,
      itemId: args.id,
      before: find(state, args.id),
      after: null,
      baseHash: state.hash,
      live: true,
    };
  },
});
