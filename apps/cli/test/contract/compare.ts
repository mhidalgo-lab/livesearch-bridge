// SPDX-License-Identifier: Apache-2.0
// Is a new public surface compatible with the recorded one (ADR-0027)? Compares two JSON Schemas in one of two
// directions, and the plain parts of the contract. Pure; the rules are docs/guide/versioning.md. What the comparison
// does not understand counts as a break, so a new construct is looked at by a person.

export type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json };
export type Schema = Readonly<Record<string, Json>>;

const isObject = (v: unknown): v is Schema => v !== null && typeof v === 'object' && !Array.isArray(v);
const schema = (v: unknown): Schema => (isObject(v) ? v : {});
const strings = (v: unknown): readonly string[] => (Array.isArray(v) ? v.map(String) : []);
export const same = (a: unknown, b: unknown): boolean => canonical(a) === canonical(b);

function canonical(v: unknown): string {
  return (
    JSON.stringify(v, (_k, x: unknown) =>
      isObject(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1))) : x,
    ) ?? 'undefined'
  );
}

/** Words for people: never part of the contract. */
const TEXT = ['title', 'description', 'examples', 'summary', '$schema', 'deprecated'];

/** A schema without its texts (a property that happens to be called `description` stays). */
export function stripText(node: unknown): Json {
  if (Array.isArray(node)) return node.map(stripText);
  if (!isObject(node)) return node as Json;
  const out: Record<string, Json> = {};
  for (const [key, value] of Object.entries(node)) {
    if (TEXT.includes(key)) continue;
    out[key] =
      ['properties', '$defs', 'patternProperties'].includes(key) && isObject(value)
        ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, stripText(v)]))
        : ['default', 'const', 'enum'].includes(key)
          ? value
          : stripText(value);
  }
  return out;
}

const typeOf = (v: Json): string =>
  v === null
    ? 'null'
    : Array.isArray(v)
      ? 'array'
      : typeof v === 'number' && Number.isInteger(v)
        ? 'integer'
        : typeof v;

/** The types a schema allows; undefined: any. */
function types(s: Schema): readonly string[] | undefined {
  const t = s['type'];
  if (typeof t === 'string') return [t];
  if (Array.isArray(t)) return t.map(String);
  const values = allowedValues(s);
  return values === undefined ? undefined : [...new Set(values.map(typeOf))];
}

function allowedValues(s: Schema): readonly Json[] | undefined {
  if (s['const'] !== undefined) return [s['const']];
  return Array.isArray(s['enum']) ? (s['enum'] as Json[]) : undefined;
}

const branches = (s: Schema): readonly Schema[] | undefined => {
  const list = s['anyOf'] ?? s['oneOf'];
  return Array.isArray(list) ? list.map(schema) : undefined;
};

const covers = (allowed: readonly string[], t: string): boolean =>
  allowed.includes(t) || (t === 'integer' && allowed.includes('number'));

const LOWER = ['minimum', 'exclusiveMinimum', 'minLength', 'minItems', 'minProperties'];
const UPPER = ['maximum', 'exclusiveMaximum', 'maxLength', 'maxItems', 'maxProperties'];
const HANDLED = new Set([
  ...LOWER,
  ...UPPER,
  ...TEXT,
  'type',
  'const',
  'enum',
  'anyOf',
  'oneOf',
  'properties',
  'required',
  'additionalProperties',
  'propertyNames',
  'items',
  'default',
]);

/**
 * Input: whatever the old schema accepted must still be accepted, and mean the same. Returns one line per break.
 */
export function inputBreaks(before: unknown, after: unknown, at = 'input'): string[] {
  if (same(before, after)) return [];
  const a = schema(before);
  const b = schema(after);
  const out: string[] = [];
  if (!same(a['default'], b['default'])) out.push(`${at}: the default changed`);

  const was = branches(a);
  const is = branches(b);
  if (was !== undefined || is !== undefined) {
    const { default: _a, ...plainA } = a;
    const { default: _b, ...plainB } = b;
    const next = is ?? [plainB as Schema];
    for (const [i, branch] of (was ?? [plainA as Schema]).entries())
      if (!next.some((n) => inputBreaks(branch, n).length === 0))
        out.push(`${at}: alternative ${i + 1} is no longer accepted as before`);
    return out;
  }

  const newTypes = types(b);
  if (newTypes !== undefined) {
    const lost = types(a)?.filter((t) => !covers(newTypes, t)) ?? ['any type'];
    if (lost.length > 0) return [...out, `${at}: no longer accepts ${lost.join(', ')}`];
  }
  const newValues = allowedValues(b);
  if (newValues !== undefined) {
    const lost = allowedValues(a)?.filter((v) => !newValues.some((n) => same(n, v)));
    if (lost === undefined) out.push(`${at}: now accepts listed values only`);
    else if (lost.length > 0)
      out.push(`${at}: no longer accepts ${lost.map((v) => JSON.stringify(v)).join(', ')}`);
  }
  for (const key of LOWER)
    if (typeof b[key] === 'number' && !(typeof a[key] === 'number' && a[key] >= b[key]))
      out.push(`${at}: ${key} is stricter`);
  for (const key of UPPER)
    if (typeof b[key] === 'number' && !(typeof a[key] === 'number' && a[key] <= b[key]))
      out.push(`${at}: ${key} is stricter`);
  // `pattern`, `format` and the rest: dropping one accepts more, changing or adding one is for a person to judge.
  for (const key of Object.keys(b))
    if (!HANDLED.has(key) && !same(a[key], b[key])) out.push(`${at}: ${key} changed`);
  if (a['$ref'] !== undefined && b['$ref'] === undefined) out.push(`${at}: $ref changed`);

  const oldProps = schema(a['properties']);
  const newProps = schema(b['properties']);
  for (const [name, value] of Object.entries(oldProps)) {
    if (newProps[name] === undefined) out.push(`${at}.${name}: removed`);
    else out.push(...inputBreaks(value, newProps[name], `${at}.${name}`));
  }
  const required = strings(a['required']);
  for (const name of strings(b['required']))
    if (!required.includes(name)) out.push(`${at}.${name}: now required`);
  if (b['additionalProperties'] !== undefined && b['additionalProperties'] !== true) {
    const old = a['additionalProperties'];
    if (b['additionalProperties'] === false) {
      if (old !== false) out.push(`${at}: other properties are no longer accepted`);
    } else if (old !== false) out.push(...inputBreaks(old ?? {}, b['additionalProperties'], `${at}.*`));
  }
  if (b['propertyNames'] !== undefined)
    out.push(...inputBreaks(a['propertyNames'] ?? {}, b['propertyNames'], `${at} (names)`));
  if (b['items'] !== undefined) out.push(...inputBreaks(a['items'] ?? {}, b['items'], `${at}[]`));
  return out;
}

/**
 * Output: a reader of the old shape can read the new one. New fields and new enum values are additions; a field that
 * goes away, may now be missing, or has another type is a break.
 */
export function outputBreaks(before: unknown, after: unknown, at = 'output'): string[] {
  if (same(before, after)) return [];
  const a = schema(before);
  const b = schema(after);
  const was = branches(a);
  const is = branches(b);
  if (was !== undefined || is !== undefined) {
    const known = was ?? [a];
    return (is ?? [b]).flatMap((branch, i) =>
      known.some((k) => outputBreaks(k, branch).length === 0)
        ? []
        : [`${at}: alternative ${i + 1} is new or changed`],
    );
  }
  const oldTypes = types(a);
  if (oldTypes !== undefined) {
    const added = types(b)?.filter((t) => !covers(oldTypes, t)) ?? ['any type'];
    if (added.length > 0) return [`${at}: may now be ${added.join(', ')}`];
  }
  const out: string[] = [];
  if (!same(a['$ref'], b['$ref'])) out.push(`${at}: $ref changed`);
  if (!same(a['format'], b['format'])) out.push(`${at}: format changed`);
  const newProps = schema(b['properties']);
  for (const [name, value] of Object.entries(schema(a['properties']))) {
    if (newProps[name] === undefined) out.push(`${at}.${name}: removed`);
    else out.push(...outputBreaks(value, newProps[name], `${at}.${name}`));
  }
  const required = strings(b['required']);
  for (const name of strings(a['required']))
    if (newProps[name] !== undefined && !required.includes(name))
      out.push(`${at}.${name}: may now be missing`);
  if (isObject(a['additionalProperties']))
    out.push(...outputBreaks(a['additionalProperties'], b['additionalProperties'], `${at}.*`));
  if (a['items'] !== undefined) out.push(...outputBreaks(a['items'], b['items'], `${at}[]`));
  return out;
}
