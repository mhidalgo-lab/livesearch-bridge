// SPDX-License-Identifier: Apache-2.0
// Text that came from Live Search, made safe to show (ADR-0008, THREAT_MODEL T1): control, bidirectional and
// zero-width characters removed, and HTML (product descriptions) turned into plain text by a linear scanner. Workers
// have no DOMParser, and hostile markup must not be able to make the conversion slow or large.

// C0 controls except tab, line feed and carriage return; DEL and C1 controls.
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point.
const CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g;
// Bidirectional marks, embeddings, overrides and isolates (Trojan Source), and zero-width characters.
const INVISIBLE_RE = /[\u061C\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g;
const LINE_SEPARATOR_RE = /\r\n?|[\u2028\u2029]/g;

/** Strips control, bidi and zero-width characters and normalises line breaks to `\n`. */
export function cleanText(text: string): string {
  return text.replace(LINE_SEPARATOR_RE, '\n').replace(CONTROL_RE, '').replace(INVISIBLE_RE, '');
}

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  rsquo: '’',
  lsquo: '‘',
  rdquo: '”',
  ldquo: '“',
  trade: '™',
  reg: '®',
  copy: '©',
  deg: '°',
};

function codePoint(n: number): string {
  return Number.isInteger(n) && n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff)
    ? String.fromCodePoint(n)
    : '�';
}

/** Decodes the common named entities and every numeric one; unknown names stay as written. */
export function decodeEntities(text: string): string {
  if (!text.includes('&')) return text;
  return text.replace(
    /&(#[0-9]{1,7}|#[xX][0-9a-fA-F]{1,6}|[A-Za-z][A-Za-z0-9]{1,31});/g,
    (m, body: string) => {
      if (body[0] === '#') {
        return codePoint(
          body[1] === 'x' || body[1] === 'X' ? Number.parseInt(body.slice(2), 16) : Number(body.slice(1)),
        );
      }
      return NAMED_ENTITIES[body] ?? m;
    },
  );
}

/** Largest HTML input converted; the rest is dropped before scanning (bounded work on hostile input). */
export const MAX_HTML_INPUT_CHARS = 65_536;

const BLOCK_TAGS = new Set([
  'p',
  'div',
  'br',
  'li',
  'ul',
  'ol',
  'tr',
  'table',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
]);
const DROP_TAGS = new Set(['script', 'style', 'template', 'noscript', 'iframe', 'object', 'svg']);

/**
 * HTML to plain text in one linear pass: tags removed, block tags become line breaks, `<script>`-like elements are
 * dropped with their content, entities decoded, whitespace collapsed. Never produces markup.
 */
export function htmlToText(html: string): string {
  const input = html.length > MAX_HTML_INPUT_CHARS ? html.slice(0, MAX_HTML_INPUT_CHARS) : html;
  let out = '';
  let i = 0;
  let dropping: string | undefined;
  while (i < input.length) {
    const lt = input.indexOf('<', i);
    if (lt === -1) {
      if (dropping === undefined) out += input.slice(i);
      break;
    }
    if (dropping === undefined) out += input.slice(i, lt);
    const gt = input.indexOf('>', lt + 1);
    if (gt === -1) break; // an unterminated tag: drop the rest
    const tag = input.slice(lt + 1, Math.min(gt, lt + 40));
    const m = /^(\/?)([A-Za-z][A-Za-z0-9]*)/.exec(tag);
    if (m?.[2]) {
      const name = m[2].toLowerCase();
      const closing = m[1] === '/';
      if (dropping !== undefined) {
        if (closing && name === dropping) dropping = undefined;
      } else if (!closing && DROP_TAGS.has(name)) {
        dropping = name;
      } else if (BLOCK_TAGS.has(name)) {
        out += '\n';
      }
    }
    i = gt + 1;
  }
  return cleanText(decodeEntities(out))
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
