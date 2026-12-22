// SPDX-License-Identifier: Apache-2.0
// A change in words, once, for every place a person or the model reads it: the tool result, the elicitation and the
// approval page. Nothing is shortened here: what cannot be shown whole cannot be approved there.
import type { ChangeRecord, ChangeTarget, WriteItem } from './types.ts';

export interface DiffRow {
  /** Our own label. */
  readonly field: string;
  /** Item text: untrusted. Empty when not set. */
  readonly before: string;
  readonly after: string;
}

// Characters a person cannot see or that reorder what they see. An approval shows them as codes instead of hiding them.
const HIDDEN_RE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: showing control characters is the point.
  /[\u0000-\u001F\u007F-\u00A0\u00AD\u061C\u115F\u1160\u17B4\u17B5\u180E\u2000-\u200F\u2028-\u202F\u205F-\u206F\u3000\u3164\uFEFF\uFFA0\uFFF0-\uFFFB]|\u034F|[\u180B-\u180D\u180F]|[\uFE00-\uFE0F]|[\u{E0000}-\u{E0FFF}]/gu;

/** Text with invisible and direction characters written as `\u{202E}`. */
export const visible = (text: string): string =>
  text.replace(HIDDEN_RE, (c) => `\\u{${(c.codePointAt(0) as number).toString(16).toUpperCase()}}`);

/** Quoted, so where a value starts and ends cannot be faked by its content. */
const q = (value: unknown): string =>
  `"${visible(String(value ?? ''))
    .replace(/\\(?!u\{)/g, '\\\\')
    .replace(/"/g, '\\"')}"`;
const words = (value: unknown): string =>
  String(value ?? '')
    .toLowerCase()
    .replace(/_/g, ' ');
type Raw = Record<string, unknown>;

function fields(target: ChangeTarget, item: WriteItem | null): Map<string, string> {
  const out = new Map<string, string>();
  if (item === null) return out;
  const set = (name: string, value: string) => {
    if (value !== '') out.set(name, value);
  };
  if (target.kind === 'synonyms') {
    set('kind', words(item['type']));
    if (item['anchor']) set('anchor', q(item['anchor']));
    set('terms', ((item['terms'] as unknown[]) ?? []).map(q).join(', '));
    return out;
  }
  if (target.kind === 'search-rules') {
    set('name', q(item['name']));
    if (item['description']) set('description', q(item['description']));
    set('status', words(item['status']));
    const frame = item['timeframe'] as Raw | undefined;
    if (frame?.['start'] || frame?.['end'])
      set('schedule', `from ${q(frame['start'])} to ${q(frame['end'])}`);
    const group = item['queryConditionGroup'] as Raw | undefined;
    const conditions = (group?.['queryConditions'] as Raw[] | undefined) ?? [];
    set(
      'when the search phrase',
      conditions
        .map((c) => `${words(c['type'])} ${q(c['value'])}`)
        .join(` ${String(group?.['joinOperator'] ?? '?')} `),
    );
  } else set('category', q(target.path));
  set(
    'actions',
    ((item['events'] as Raw[] | undefined) ?? [])
      .map((e) => {
        const action = (e['action'] ?? {}) as Raw;
        const slot = action['slot'];
        return `${words(action['type'])} ${q(e['targetValue'])}${typeof slot === 'number' && (slot > 0 || action['type'] === 'PIN') ? ` at position ${slot}` : ''}${e['notes'] ? ` (note ${q(e['notes'])})` : ''}`;
      })
      .join('; '),
  );
  const ranking = item['rankingType'];
  if (ranking !== undefined && ranking !== 'NONE')
    set(
      'ranking',
      `${words(ranking)}${ranking === 'TRENDING' ? `, ${words(item['trendingWindow'])} days` : ''}, boost ${String(item['rankingBoost'] ?? 'default')}`,
    );
  return out;
}

/** Every field that differs, and for a new or deleted item every field. */
export function diffRows(change: Pick<ChangeRecord, 'target' | 'before' | 'after'>): DiffRow[] {
  const before = fields(change.target, change.before);
  const after = fields(change.target, change.after);
  return [...new Set([...before.keys(), ...after.keys()])]
    .map((field) => ({ field, before: before.get(field) ?? '', after: after.get(field) ?? '' }))
    .filter((r) => r.before !== r.after);
}

const NOUN: Record<ChangeTarget['kind'], string> = {
  synonyms: 'synonym group',
  'search-rules': 'search rule',
  'category-rule': 'category rule',
};

/** "Create a synonym group", our own words only. */
export function changeTitle(change: Pick<ChangeRecord, 'target' | 'before' | 'after' | 'undoOf'>): string {
  const verb = change.before === null ? 'Create' : change.after === null ? 'Delete' : 'Change';
  const undo = change.undoOf === null ? '' : ' (undoes an earlier change)';
  return `${verb} a ${NOUN[change.target.kind]}${undo}`;
}

/** What identifies an item that is changed or deleted, for a person: its name, or its words. */
export function itemLabel(change: Pick<ChangeRecord, 'target' | 'before' | 'after'>): string {
  const item = change.before ?? change.after ?? {};
  if (change.target.kind === 'category-rule') return q(change.target.path);
  if (change.target.kind === 'search-rules') return q(item['name']);
  const terms = (item['terms'] as unknown[] | undefined) ?? [];
  return item['anchor'] ? q(item['anchor']) : q(terms[0]);
}

export const LIVE_TEXT = 'LIVE: shoppers see this as soon as you approve.';
export const NOT_LIVE_TEXT =
  'Not live: shoppers see no difference until the rule is enabled or its schedule starts.';

function previewLines(preview: NonNullable<ChangeRecord['preview']>): string[] {
  return [
    '',
    `${preview.title}:`,
    ...preview.rows.map(
      (r) =>
        `  ${preview.columns
          .filter((c) => (r[c] ?? '') !== '')
          .map((c) => `${c} ${typeof r[c] === 'number' ? r[c] : q(r[c])}`)
          .join(', ')}`,
    ),
  ];
}

/**
 * The whole change in plain text, for an elicitation. The preview of today's results is context: when it does not fit,
 * the message says so. The change itself is never shortened.
 */
export function approvalMessage(change: ChangeRecord, storeView: string): string {
  const message = changeMessage(change, storeView);
  if (change.preview === null) return message;
  const full = `${message}\n${previewLines(change.preview).join('\n')}`;
  return full.length <= MAX_ELICITATION_CHARS
    ? full
    : `${message}\n\nThe preview of today's results is too long to show here; it is in the tool result.`;
}

function changeMessage(change: ChangeRecord, storeView: string): string {
  const rows = diffRows(change);
  return [
    `${changeTitle(change)} in scope "${change.scopeName}" (${storeView}).`,
    change.live ? LIVE_TEXT : NOT_LIVE_TEXT,
    ...change.warnings.map((w) => `Note: ${w}`),
    '',
    `Item: ${itemLabel(change)}`,
    ...rows.flatMap((r) =>
      change.before === null
        ? [`  ${r.field}: ${r.after}`]
        : change.after === null
          ? [`  ${r.field}: ${r.before}`]
          : [
              `  ${r.field}:`,
              `    now:   ${r.before || '(not set)'}`,
              `    after: ${r.after || '(not set)'}`,
            ],
    ),
  ].join('\n');
}
/** Longer than this and a client may cut it, so the change needs its page. */
export const MAX_ELICITATION_CHARS = 4000;
