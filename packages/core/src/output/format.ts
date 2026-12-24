// SPDX-License-Identifier: Apache-2.0
// Rows to text (ADR-0008): a Markdown table, CSV or JSON, with caps on rows, value length, columns and total size.
// Every cut is reported, so an agent never mistakes a truncated answer for a complete one.
import { cleanText, cutText } from './text.ts';

export type OutputFormat = 'auto' | 'table' | 'csv' | 'json';
export type RenderedFormat = Exclude<OutputFormat, 'auto'>;

export const OUTPUT_FORMATS: readonly OutputFormat[] = Object.freeze(['auto', 'table', 'csv', 'json']);

/** `auto` renders a table up to this many columns, CSV above it. */
export const TABLE_MAX_COLUMNS = 8;

export interface OutputCaps {
  /** Rows rendered. */
  readonly maxRows: number;
  /** Characters per value. */
  readonly maxValueChars: number;
  /** Characters of the whole data block. */
  readonly maxBlockChars: number;
  /** Columns rendered. */
  readonly maxColumns: number;
}

export const DEFAULT_OUTPUT_CAPS: OutputCaps = Object.freeze({
  maxRows: 100,
  maxValueChars: 300,
  maxBlockChars: 24_000,
  maxColumns: 50,
});

export const MAX_OUTPUT_CAPS: OutputCaps = Object.freeze({
  maxRows: 1_000,
  maxValueChars: 4_000,
  maxBlockChars: 100_000,
  maxColumns: 200,
});

/** Caller caps tighten the defaults' hard maximums, never exceed them. */
export function resolveCaps(options: Partial<OutputCaps> = {}): OutputCaps {
  const pick = (k: keyof OutputCaps) =>
    Math.max(1, Math.min(MAX_OUTPUT_CAPS[k], Math.floor(options[k] ?? DEFAULT_OUTPUT_CAPS[k])));
  return {
    maxRows: pick('maxRows'),
    maxValueChars: pick('maxValueChars'),
    maxBlockChars: pick('maxBlockChars'),
    maxColumns: pick('maxColumns'),
  };
}

/** Any flat object; values are read by column name. */
export type Row = object;

export interface FormattedRows {
  readonly text: string;
  readonly format: RenderedFormat;
  readonly rowsShown: number;
  readonly rowsCut: number;
  readonly valuesCut: number;
  readonly columnsCut: number;
  /** The block hit `maxBlockChars` and was cut at a row boundary. */
  readonly blockCut: boolean;
}

/** Every string inside a value, keys included, cleaned; nesting beyond any answer we read is dropped. */
export function cleanDeep(value: unknown, clean: (text: string) => string = cleanText, depth = 0): unknown {
  if (typeof value === 'string') return clean(value);
  if (value === null || typeof value !== 'object') return value;
  if (depth > 16) return null;
  if (Array.isArray(value)) return value.map((v) => cleanDeep(v, clean, depth + 1));
  const out = new Map<string, unknown>();
  const next = new Map<string, number>();
  for (const [k, v] of Object.entries(value)) {
    // Two keys that differ only by what was removed: both values stay, and the second says so.
    const key = clean(k);
    let name = key;
    if (out.has(name)) {
      let n = next.get(key) ?? 2;
      while (out.has(`${key} (${n})`)) n++;
      name = `${key} (${n})`;
      next.set(key, n + 1);
    }
    out.set(name, cleanDeep(v, clean, depth + 1));
  }
  return Object.fromEntries(out);
}

/** Any value as one line of text: cleaned, newlines flattened, cut at `max` with an ellipsis. */
export function cell(value: unknown, max: number): { text: string; cut: boolean } {
  let text: string;
  if (value === undefined || value === null) text = '';
  else if (typeof value === 'string') text = value;
  else if (typeof value === 'number' || typeof value === 'boolean') text = String(value);
  else if (Array.isArray(value)) text = value.map((v) => cell(v, max).text).join(', ');
  else text = JSON.stringify(cleanDeep(value));
  // One match per run of spaces: `\s*\n\s*` takes quadratic time on a long run without a line break.
  text = cleanText(text).replace(/\s+/g, (run) => (run.includes('\n') ? ' ' : run));
  if (text.length <= max) return { text, cut: false };
  return { text: `${cutText(text, max - 1)}…`, cut: true };
}

/** CSV injection: a value a spreadsheet would run as a formula gets a leading apostrophe. */
function csvSafe(text: string): string {
  const neutral = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return /[",\n]/.test(neutral) ? `"${neutral.replace(/"/g, '""')}"` : neutral;
}

const tableSafe = (text: string): string => text.replace(/\\/g, '\\\\').replace(/\|/g, '\\|');

/** Renders rows with the given column order. Columns not listed are ignored. */
export function formatRows(
  rows: readonly Row[],
  columns: readonly string[],
  format: OutputFormat = 'auto',
  caps: OutputCaps = DEFAULT_OUTPUT_CAPS,
): FormattedRows {
  const cols = columns.slice(0, caps.maxColumns);
  const rendered: RenderedFormat =
    format === 'auto' ? (cols.length <= TABLE_MAX_COLUMNS ? 'table' : 'csv') : format;
  const take = rows.slice(0, caps.maxRows);
  let valuesCut = 0;
  const lines: string[] = [];
  const header =
    rendered === 'table'
      ? [`| ${cols.map(tableSafe).join(' | ')} |`, `|${cols.map(() => '---').join('|')}|`]
      : rendered === 'csv'
        ? [cols.map(csvSafe).join(',')]
        : [];
  let size = header.join('\n').length;
  let shown = 0;
  let blockCut = false;
  for (const row of take) {
    let line: string;
    if (rendered === 'json') {
      const obj: Record<string, unknown> = {};
      for (const c of cols) {
        const v = (row as Record<string, unknown>)[c];
        if (v === undefined) continue;
        if (typeof v === 'string') {
          const r = cell(v, caps.maxValueChars);
          if (r.cut) valuesCut++;
          obj[c] = r.text;
        } else obj[c] = cleanDeep(v);
      }
      line = JSON.stringify(obj);
    } else {
      const cells = cols.map((c) => {
        const r = cell((row as Record<string, unknown>)[c], caps.maxValueChars);
        if (r.cut) valuesCut++;
        return rendered === 'table' ? tableSafe(r.text) : csvSafe(r.text);
      });
      line = rendered === 'table' ? `| ${cells.join(' | ')} |` : cells.join(',');
    }
    if (size + line.length + 1 > caps.maxBlockChars) {
      blockCut = true;
      break;
    }
    size += line.length + 1;
    lines.push(line);
    shown++;
  }
  const body = rendered === 'json' ? `[\n${lines.join(',\n')}\n]` : [...header, ...lines].join('\n');
  return {
    text: body,
    format: rendered,
    rowsShown: shown,
    rowsCut: rows.length - shown,
    valuesCut,
    columnsCut: columns.length - cols.length,
    blockCut,
  };
}
