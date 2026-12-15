// SPDX-License-Identifier: Apache-2.0
import type { Io } from '../main.ts';

/** Control characters from a remote server must not reach the terminal (escape sequences). */
export function plain(text: string): string {
  let out = '';
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    out += code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029 ? '?' : ch;
  }
  return out;
}

function cell(key: string, value: unknown): string {
  if (value === null || value === undefined) return '-';
  if (typeof value === 'number' && /At$|^at$/.test(key)) return new Date(value).toISOString();
  if (Array.isArray(value)) return value.length === 0 ? '-' : value.map((v) => plain(String(v))).join(',');
  if (typeof value === 'object') return plain(JSON.stringify(value));
  return plain(String(value));
}

export function table(rows: ReadonlyArray<Record<string, unknown>>, columns: readonly string[]): string[] {
  if (rows.length === 0) return ['(none)'];
  const cells = rows.map((r) => columns.map((c) => cell(c, r[c])));
  const widths = columns.map((c, i) => Math.max(c.length, ...cells.map((row) => (row[i] as string).length)));
  const line = (parts: readonly string[]): string =>
    parts
      .map((p, i) => p.padEnd(widths[i] as number))
      .join('  ')
      .trimEnd();
  return [line(columns.map((c) => c.toUpperCase())), ...cells.map(line)];
}

export function fields(record: Record<string, unknown>, keys?: readonly string[]): string[] {
  const names = keys ?? Object.keys(record);
  const width = Math.max(...names.map((k) => k.length));
  return names.map((k) => `${k.padEnd(width)}  ${cell(k, record[k])}`);
}

export interface Printer {
  readonly json: boolean;
  /** The result: JSON in `--json` mode, otherwise the human lines. */
  result(data: unknown, human: () => readonly string[]): void;
  note(text: string): void;
}

export function printer(io: Io, json: boolean): Printer {
  return {
    json,
    result(data, human) {
      if (json) io.out(JSON.stringify(data ?? { ok: true }, null, 2));
      else for (const line of human()) io.out(line);
    },
    note(text) {
      if (!json) io.err(text);
    },
  };
}
