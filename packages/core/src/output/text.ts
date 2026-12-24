// SPDX-License-Identifier: Apache-2.0
// Text that came from Live Search, made safe to show (ADR-0008, THREAT_MODEL T1): control, bidirectional and
// zero-width characters removed, and HTML (product descriptions) turned into plain text by a linear scanner. Workers
// have no DOMParser, and hostile markup must not be able to make the conversion slow or large.

// C0 controls except tab, line feed and carriage return; DEL and C1 controls.
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point.
const CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g;
// Everything Unicode says to draw as nothing (`Default_Ignorable_Code_Point`: bidirectional marks and overrides,
// zero-width characters, tags, variation selectors, fillers), and the interlinear annotation marks. They can reorder what
// a person sees or spell out text that only a model sees. The first group is what real text needs and is kept: the three
// subdivision flags (England, Scotland, Wales), an emoji or text selector right after an emoji or in a keycap, and one of
// the first four ideographic selectors right after an ideograph (Japanese names). The choice left is at most two bits
// per visible character that can take one.
const INVISIBLE_RE =
  /(\u{1F3F4}\u{E0067}\u{E0062}(?:\u{E0065}\u{E006E}\u{E0067}|\u{E0073}\u{E0063}\u{E0074}|\u{E0077}\u{E006C}\u{E0073})\u{E007F}|(?<=\p{Extended_Pictographic})[\uFE0E\uFE0F]|(?<=[0-9#*])\uFE0F(?=\u20E3)|(?<=\p{Ideographic})[\u{E0100}-\u{E0103}])|[\p{Default_Ignorable_Code_Point}\uFFF9-\uFFFB]/gu;
/** Half a surrogate pair: not text, and some clients and model APIs refuse a message that holds one. */
const LONE_SURROGATE_RE = /\p{Cs}/gu;
const LINE_SEPARATOR_RE = /\r\n?|[\u2028\u2029]/g;

/** Lone surrogates become U+FFFD, so the text can be encoded (`encodeURIComponent` throws on one). */
export function wellFormed(text: string): string {
  return text.replace(LONE_SURROGATE_RE, '\uFFFD');
}

/** Strips control, bidi, zero-width and every other invisible character that text does not need, and normalises line breaks to `\n`. */
export function cleanText(text: string): string {
  return (
    wellFormed(text)
      .replace(LINE_SEPARATOR_RE, '\n')
      .replace(CONTROL_RE, '')
      .replace(INVISIBLE_RE, '$1')
      // The blank braille cell looks like a space.
      .replaceAll('\u2800', ' ')
  );
}

/** The first `max` UTF-16 units of a text, without leaving half a surrogate pair at the end. */
export function cutText(text: string, max: number): string {
  const end = max > 0 && max < text.length && /[\uD800-\uDBFF]/.test(text[max - 1] ?? '') ? max - 1 : max;
  return text.slice(0, Math.max(0, end));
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
