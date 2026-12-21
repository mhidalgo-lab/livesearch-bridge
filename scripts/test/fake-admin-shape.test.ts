// SPDX-License-Identifier: Apache-2.0
// The fake admin API's default answers must look like the real schema: every field name, and every enum value, in
// a default answer exists in the admin schema snapshot (scripts/fixtures/search-admin-schema.json.gz, from the
// spike's introspection). A fake that drifts from the schema makes tools pass tests they would fail upstream.
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { FakeAdmin } from '../../packages/core/test/harness/fake-admin.ts';

interface TypeRef {
  readonly kind: string;
  readonly name: string | null;
  readonly ofType: TypeRef | null;
}
interface SchemaType {
  readonly name: string;
  readonly kind: string;
  readonly fields: ReadonlyArray<{ readonly name: string; readonly type: TypeRef }> | null;
  readonly enumValues: ReadonlyArray<{ readonly name: string }> | null;
}
interface Schema {
  readonly queryType: { readonly name: string };
  readonly types: readonly SchemaType[];
}

function loadSchema(): Schema {
  const raw = gunzipSync(readFileSync(new URL('../fixtures/search-admin-schema.json.gz', import.meta.url)));
  const json = JSON.parse(raw.toString('utf8')) as { data?: { __schema: Schema }; __schema?: Schema };
  return (json.data?.__schema ?? json.__schema) as Schema;
}

const schema = loadSchema();
const types = new Map(schema.types.map((t) => [t.name, t]));
const namedOf = (t: TypeRef): string => (t.ofType === null ? (t.name as string) : namedOf(t.ofType));

/** Problems found in `value` against the named type, as paths. */
function check(value: unknown, typeName: string, path: string, problems: string[]): void {
  if (value === null || value === undefined) return;
  if (Array.isArray(value)) {
    for (const [i, item] of value.entries()) check(item, typeName, `${path}[${i}]`, problems);
    return;
  }
  const type = types.get(typeName);
  if (type === undefined) {
    problems.push(`${path}: unknown type ${typeName}`);
    return;
  }
  if (type.kind === 'ENUM') {
    if (!type.enumValues?.some((e) => e.name === value))
      problems.push(`${path}: ${String(value)} is not a ${typeName}`);
    return;
  }
  if (type.kind === 'SCALAR') return;
  if (typeof value !== 'object') {
    problems.push(`${path}: a ${typeof value} where ${typeName} is an object`);
    return;
  }
  for (const [key, child] of Object.entries(value)) {
    const field = type.fields?.find((f) => f.name === key);
    if (field === undefined) problems.push(`${path}.${key}: not a field of ${typeName}`);
    else check(child, namedOf(field.type), `${path}.${key}`, problems);
  }
}

describe('the fake admin API defaults match the schema snapshot', () => {
  const root = types.get(schema.queryType.name) as SchemaType;
  const answers = new FakeAdmin().answers;

  for (const [field, answer] of Object.entries(answers)) {
    if (field === '__typename') continue;
    it(`${field}`, () => {
      const def = root.fields?.find((f) => f.name === field);
      expect(def, `${field} is a root field of the admin schema`).toBeDefined();
      const problems: string[] = [];
      check(answer, namedOf((def as NonNullable<typeof def>).type), field, problems);
      expect(problems).toEqual([]);
    });
  }

  it('the checker itself catches an old-shape rule', () => {
    const problems: string[] = [];
    check(
      { queryRules: [{ id: 'x', status: 'ENABLED', queryConditionGroup: { operator: 'AND' } }] },
      'QueryRulesQueryResponse',
      'q',
      problems,
    );
    expect(problems).toHaveLength(2);
  });
});
