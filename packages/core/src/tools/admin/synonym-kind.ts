// SPDX-License-Identifier: Apache-2.0
// How a synonym group reads. The service's `type` decides: an equivalent group may have an anchor too (then the anchor
// is one more word of the group, not repeated in its terms), so the anchor alone says nothing (RESEARCH.md, P8-01).

export type SynonymKind = 'one_way' | 'equivalent';

export const KNOWN_SYNONYM_TYPES: ReadonlySet<string> = new Set(['ONE_WAY', 'EQUIVALENT']);

/** The kind the type names; for a type this server does not know, a group with an anchor reads as one_way. */
export function synonymKind(type: string | null, anchor: string | null): SynonymKind {
  if (type === 'ONE_WAY') return 'one_way';
  if (type === 'EQUIVALENT') return 'equivalent';
  return anchor !== null && anchor !== '' ? 'one_way' : 'equivalent';
}
