// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { fields, plain, table } from '../src/admin/output.ts';

const ESC = String.fromCharCode(27);
const C1 = String.fromCharCode(0x9b);

describe('terminal output of remote data', () => {
  it('plain() neutralises control characters', () => {
    expect(plain(`a${ESC}[2Jb${C1}c\u2028d`)).toBe('a?[2Jb?c?d');
  });

  it('table cells and field values never carry an escape sequence, in strings, arrays or objects', () => {
    const hostile = `x${ESC}]0;owned\u0007${C1}y`;
    const rows = [{ name: hostile, scopes: [hostile, 'ok'], nested: { a: hostile }, at: null }];
    const lines = [...table(rows, ['name', 'scopes', 'nested', 'at']), ...fields(rows[0] as never)];
    for (const line of lines) {
      // biome-ignore lint/suspicious/noControlCharactersInRegex: this is exactly what must be absent
      expect(line).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029]/);
    }
    expect(lines.join('\n')).toContain('x?]0;owned?');
  });
});
