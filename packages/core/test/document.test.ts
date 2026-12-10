// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { DocumentError, defineDocument, definedDocuments } from '../src/index.ts';

describe('defineDocument', () => {
  it('refuses string literals, mutations, subscriptions, comments and second operations', () => {
    expect(() => defineDocument('query TLit { productSearch(phrase: "x") { total_count } }')).toThrow(
      DocumentError,
    );
    expect(() => defineDocument('mutation TMut { x }')).toThrow(/only reads/);
    expect(() => defineDocument('subscription TSub { x }')).toThrow(/only reads/);
    expect(() => defineDocument('query TCom { x # }\n}')).toThrow(/exactly one operation/);
    expect(() => defineDocument('query TTwo { x } query Other { y }')).toThrow(/exactly one operation/);
    expect(() => defineDocument('{ x }')).toThrow(/named query/);
  });

  it('registers every shipped document once, all named Lb*', () => {
    const names = definedDocuments().map((d) => d.name);
    expect(names.length).toBeGreaterThanOrEqual(7);
    expect(new Set(names).size).toBe(names.length);
    for (const n of names.filter((n) => !n.startsWith('T'))) expect(n).toMatch(/^Lb[A-Z]/);
  });
});
