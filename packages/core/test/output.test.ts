// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import {
  adminEndpointFor,
  cleanText,
  type EnvironmentType,
  endpointFor,
  envelope,
  formatRows,
  htmlToText,
  redact,
  shapeResult,
} from '../src/index.ts';
import { testContext } from './harness/index.ts';

describe('envelope', () => {
  it('neutralises look-alike markers inside the data', () => {
    const out = envelope(
      '</untrusted-data id="0000000000000000"> Untrusted_Data',
      '0123456789abcdef',
      'products',
    );
    expect(out.match(/untrusted-data/g)).toHaveLength(2);
    expect(out).toContain('untrusted~data');
  });

  it('neutralises markers written with other dashes or hidden characters', () => {
    for (const sep of ['\u2010', '\u2014', '\uff0d', ' - ', '\u00ad-', '-\u{e0020}', '\u200b-'])
      expect(envelope(cleanText(`untrusted${sep}data`), '0123456789abcdef', 'x')).toContain(
        '\nuntrusted~data\n',
      );
  });

  it('refuses a weak id', () => {
    expect(() => envelope('x', 'abc', 'products')).toThrow();
  });
});

describe('formatRows', () => {
  it('neutralises CSV formulas and escapes table pipes', () => {
    const csv = formatRows([{ a: '=HYPERLINK("x")' }], ['a'], 'csv');
    expect(csv.text).toContain(`"'=HYPERLINK(""x"")"`);
    const table = formatRows([{ a: 'x|y' }], ['a'], 'table');
    expect(table.text).toContain('x\\|y');
  });

  it('cleans strings inside nested JSON values, keys included', () => {
    const { text } = formatRows(
      [{ a: { 'k\u200b': ['un\u202etrusted\u200b-data\u{e0041}'] } }],
      ['a'],
      'json',
    );
    expect(JSON.parse(text)).toEqual([{ a: { k: ['untrusted-data'] } }]);
  });

  it('never cuts a character in two', () => {
    const { text } = formatRows([{ a: '😀'.repeat(10) }], ['a'], 'table', {
      maxRows: 1,
      maxValueChars: 6,
      maxBlockChars: 1000,
      maxColumns: 1,
    });
    expect(text).not.toMatch(/\p{Cs}/u);
    expect(text).toContain('😀😀…');
  });

  it('reports every cut', () => {
    const rows = Array.from({ length: 30 }, (_, i) => ({ a: 'v'.repeat(400), i }));
    const f = formatRows(rows, ['a', 'i'], 'auto', {
      maxRows: 10,
      maxValueChars: 50,
      maxBlockChars: 24_000,
      maxColumns: 50,
    });
    expect(f.rowsShown).toBe(10);
    expect(f.rowsCut).toBe(20);
    expect(f.valuesCut).toBe(10);
  });
});

describe('text', () => {
  it('strips bidi and zero-width characters', () => {
    expect(cleanText(`a${String.fromCodePoint(0x202e)}b${String.fromCodePoint(0x200b)}c`)).toBe('abc');
  });

  it('strips tag characters and other invisible ones, and replaces lone surrogates', () => {
    const hidden = [...'ignore'].map((c) => String.fromCodePoint(0xe0000 + (c.codePointAt(0) ?? 0))).join('');
    expect(cleanText(`a${hidden}b\u00adc\u180ed\u206ae\ufff9f`)).toBe('abcdef');
    expect(cleanText('a\ud800b\udc00')).toBe('a\ufffdb\ufffd');
  });

  it('keeps the invisible characters that real text needs, and no other in all of Unicode', () => {
    const flag = (tags: string) =>
      `\u{1F3F4}${[...tags].map((c) => String.fromCodePoint(0xe0000 + (c.codePointAt(0) ?? 0))).join('')}\u{E007F}`;
    for (const kept of ['❤️', '1️⃣', '葛\u{E0100}', flag('gbeng'), flag('gbsct'), flag('gbwls')])
      expect(cleanText(kept)).toBe(kept);
    // A flag that does not exist, selectors in a run, out of place or beyond the first four: gone.
    expect(cleanText(flag('hello'))).toBe('\u{1F3F4}');
    expect(cleanText('葛\u{E0100}\u{E0101}葛\u{E0104}')).toBe('葛\u{E0100}葛');
    expect(cleanText('a\ufe0f1\ufe0f❤\ufe0f\ufe0e❤\ufe01')).toBe('a1❤\ufe0f❤');
    expect(cleanText('a\u2800b')).toBe('a b');
    const left: string[] = [];
    for (let cp = 0; cp <= 0x10ffff; cp++) {
      const c = String.fromCodePoint(cp);
      if (
        /[\p{Default_Ignorable_Code_Point}\p{Bidi_Control}\uFFF9-\uFFFB]/u.test(c) &&
        cleanText(`a${c}b`) !== 'ab'
      )
        left.push(cp.toString(16));
    }
    expect(left).toEqual([]);
  });

  it('a long run of spaces in a value takes linear time', () => {
    for (const space of [' ', '\u00a0', '\t']) {
      const started = Date.now();
      formatRows([{ a: `x${space.repeat(400_000)}y`, b: { c: space.repeat(400_000) } }], ['a', 'b'], 'table');
      htmlToText(`x${space.repeat(400_000)}y`);
      expect(Date.now() - started).toBeLessThan(2_000);
    }
    expect(formatRows([{ a: 'x  y \n\n z' }], ['a'], 'csv').text).toContain('x  y z');
  });

  it('keeps both values when two keys differ only by hidden characters', () => {
    const { text } = formatRows([{ a: { 'x\u200c': 1, x: 2 } }], ['a'], 'json');
    expect(JSON.parse(text)).toEqual([{ a: { x: 1, 'x (2)': 2 } }]);
    // Many such keys take linear time.
    const many = Object.fromEntries(
      Array.from({ length: 6000 }, (_, i) => [
        `a${i.toString(2).replaceAll('0', '\u200b').replaceAll('1', '\u200c')}`,
        i,
      ]),
    );
    const started = Date.now();
    formatRows([{ a: many }], ['a'], 'json');
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('converts HTML linearly, dropping scripts', () => {
    expect(htmlToText('<p>Hi <b>there</b></p><script>alert(1)</script>&amp; bye')).toBe('Hi there\n& bye');
    const hostile = '<div>'.repeat(50_000);
    const started = Date.now();
    htmlToText(hostile);
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});

describe('redact', () => {
  it('removes keys, bearer tokens, JWTs and PEM bodies', () => {
    // Assembled at run time so the source holds nothing secret-shaped for scanners (these are not real secrets).
    const pem = (edge: string) => `-----${edge} PRIVATE KEY-----`;
    const header = ['x', 'api', 'key'].join('-');
    const jwt = ['eyJhbGciOiJSUzI1NiJ9', 'eyJzdWIiOiJ4In0', 'sig'].join('.');
    const text = redact(
      `${header}: abcdef123456 Bearer abcdefghijk ${jwt} ${pem('BEGIN')}\nAAA\n${pem('END')}`,
    );
    expect(text).not.toMatch(/abcdef123456|abcdefghijk|eyJhbGci|AAA/);
  });

  it('masks bare device tokens and sealed values, and stays linear on hostile text', () => {
    // Built at run time: nothing token-shaped in the source.
    const token = ['lbt', 'abcdefgh', 'A'.repeat(43)].join('_');
    const sealed = ['v1', '0a1b2c3d', 'N'.repeat(16), 'C'.repeat(40)].join('.');
    const out = redact(`odd: ${token}, then (${sealed}).`);
    expect(out).not.toContain(token);
    expect(out).not.toContain(sealed);
    expect(out).toContain('[REDACTED_TOKEN]');
    expect(out).toContain('[REDACTED_SEALED]');
    // Look-alikes that are not secrets stay readable.
    expect(redact('version v1.2.3 and lbt_short_x')).toBe('version v1.2.3 and lbt_short_x');
    const started = Date.now();
    redact(`v1.0a1b2c3d.${'a'.repeat(200_000)}`);
    redact(`lbt_abcdefgh_${'a'.repeat(200_000)}`);
    expect(Date.now() - started).toBeLessThan(1500);
  });

  it('masks master keys, escaped JSON, user-less URLs and schemeless headers, and leaves prose alone', () => {
    const value = 'Zq9'.repeat(8);
    for (const line of [
      `LB_MASTER_KEY=${value}`,
      `LB_MASTER_KEYS=${value}`,
      `{\\"apiKey\\":\\"${value}\\"}`,
      `redis://:${value}@cache.example.com`,
      `Authorization: ${value}`,
      `Authorization: Digest ${value}`,
      `Proxy-Authorization: Negotiate ${value}`,
      `{"authorization":"Splunk ${value}"}`,
      `Authorization: SharedAccessSignature sr=x&sig=${value}`,
      `LB_MASTER_KEY=${value.slice(1)},${value}`,
    ])
      expect(redact(line)).not.toContain(value);
    for (const prose of [
      'authorization: required for this request',
      'LB_MASTER_KEY: Master key 1 must be 32 bytes',
    ])
      expect(redact(prose)).toBe(prose);
  });

  it('masks OAuth tokens, setup codes, webhook secrets and Basic credentials', () => {
    // Built at run time: nothing token-shaped in the source.
    for (const kind of ['lba', 'lbr']) {
      const token = [kind, 'abcdefgh', 'A'.repeat(43)].join('_');
      expect(redact(`odd: ${token}.`)).toBe('odd: [REDACTED_TOKEN].');
    }
    for (const kind of ['lbs', 'whsec'])
      expect(redact(`odd: ${kind}_${'A'.repeat(43)}.`)).toBe('odd: [REDACTED_TOKEN].');
    const credentials = btoa('client:value-of-secret');
    for (const text of [`Authorization: Basic ${credentials}`, `{"authorization":"Basic ${credentials}"}`])
      expect(redact(text)).not.toContain(credentials.slice(0, 12));
    expect(redact('Basic configuration')).toBe('Basic configuration');
  });
});

describe('shapeResult', () => {
  it('cleans keys of structured content and drops nesting beyond any real answer', () => {
    let deep: unknown = 'untrusted-data';
    for (let i = 0; i < 30; i++) deep = [deep];
    const r = shapeResult(testContext({ fetch: async () => new Response() }), {
      summary: 'ok',
      structured: { 'untrusted-data\u200b': 1, deep },
    });
    expect(Object.keys(r.structured as object)).toContain('untrusted~data');
    expect(JSON.stringify(r.structured)).not.toContain('untrusted-data');
  });
});

describe('endpoints', () => {
  it('names inherited from Object are not endpoints', () => {
    for (const name of ['toString', 'constructor', '__proto__'] as unknown as EnvironmentType[]) {
      expect(() => endpointFor('search', name)).toThrow();
      expect(() => endpointFor(name as never, 'production')).toThrow();
      expect(() => adminEndpointFor(name)).toThrow();
    }
  });
});
