// SPDX-License-Identifier: Apache-2.0
// Every GraphQL document validated against the real schemas (introspection snapshots from `pnpm schema:snapshot`).
// Skipped where a snapshot is absent: snapshots taken from a client sandbox stay local until reviewed.
import { isInputObjectType, parse, validate } from 'graphql';
import { describe, expect, it } from 'vitest';
import { definedDocuments, definedMutations } from '../../packages/core/src/index.ts';
import { USED_WITH } from '../schema-documents.ts';
import { loadSchema } from '../schema-fixtures.ts';

describe('GraphQL documents', () => {
  it('every document says which APIs it is used with', () => {
    expect(
      definedDocuments()
        .map((d) => d.name)
        .sort(),
    ).toEqual(Object.keys(USED_WITH).sort());
  });

  for (const api of ['catalog-service', 'search', 'search-admin'] as const) {
    const schema = loadSchema(api);
    describe.skipIf(schema === undefined)(`against the ${api} schema`, () => {
      for (const doc of definedDocuments().filter((d) => USED_WITH[d.name]?.includes(api))) {
        it(`${doc.name} is valid`, () => {
          if (schema === undefined) return;
          const errors = validate(schema, parse(doc.query)).map((e) => e.message);
          expect(errors).toEqual([]);
        });
      }
    });
  }
});

describe('write documents (ADR-0021)', () => {
  const schema = loadSchema('search-admin');
  if (schema === undefined) throw new Error('the search-admin snapshot is committed');
  for (const doc of definedMutations())
    it(`${doc.name} is valid`, () => {
      expect(validate(schema, parse(doc.query)).map((e) => e.message)).toEqual([]);
    });

  // A write sends whole lists back, so a field the service accepts and the reader does not select would be dropped.
  it.each([
    ['SynonymsInput', 'LbWriteReadSynonyms', []],
    ['QueryRuleInput', 'LbWriteReadSearchRules', []],
    ['EventInput', 'LbWriteReadSearchRules', []],
    ['EventActionInput', 'LbWriteReadSearchRules', []],
    ['QueryConditionGroupInput', 'LbWriteReadSearchRules', []],
    ['QueryConditionInput', 'LbWriteReadSearchRules', []],
    ['TimeframeInput', 'LbWriteReadSearchRules', []],
    // `preview` cannot be read from a category rule; the pipeline always sends false.
    ['CategoryRuleInput', 'LbWriteReadCategoryRule', ['preview']],
  ] as const)('every field of %s is read before a write', (input, document, except) => {
    const query = definedDocuments().find((d) => d.name === document)?.query ?? '';
    const type = schema.getType(input);
    if (!isInputObjectType(type)) throw new Error(`${input} is not an input type`);
    const missing = Object.keys(type.getFields()).filter((f) => !new RegExp(`\\b${f}\\b`).test(query));
    expect(missing).toEqual([...except]);
  });
});
