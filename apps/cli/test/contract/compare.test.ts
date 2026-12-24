// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { inputBreaks, outputBreaks, stripText } from './compare.ts';

const object = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});

describe('inputBreaks', () => {
  const allowed: Array<[string, unknown, unknown]> = [
    ['a new optional argument', object({ a: { type: 'string' } }), object({ a: { type: 'string' }, b: {} })],
    ['a wider range', { type: 'integer', maximum: 50 }, { type: 'integer', maximum: 100 }],
    ['no range', { type: 'string', maxLength: 5 }, { type: 'string' }],
    ['a new enum value', { type: 'string', enum: ['a'] }, { type: 'string', enum: ['a', 'b'] }],
    ['any string instead of an enum', { type: 'string', enum: ['a'] }, { type: 'string' }],
    ['number instead of integer', { type: 'integer' }, { type: 'number' }],
    ['an argument that stops being required', object({ a: {} }, ['a']), object({ a: {} })],
    ['an alternative more', { type: 'string' }, { anyOf: [{ type: 'string' }, { type: 'null' }] }],
    ['a dropped pattern', { type: 'string', pattern: 'x' }, { type: 'string' }],
  ];
  it.each(allowed)('allows %s', (_t, a, b) => expect(inputBreaks(a, b)).toEqual([]));

  const refused: Array<[string, unknown, unknown, RegExp]> = [
    ['a removed argument', object({ a: {} }), object({}), /input\.a: removed/],
    ['a new required argument', object({ a: {} }), object({ a: {}, b: {} }, ['b']), /input\.b: now required/],
    ['a lower maximum', { type: 'integer', maximum: 50 }, { type: 'integer', maximum: 10 }, /maximum/],
    ['a new minimum', { type: 'string' }, { type: 'string', minLength: 1 }, /minLength/],
    ['a removed enum value', { enum: ['a', 'b'] }, { enum: ['a'] }, /no longer accepts "b"/],
    ['an enum instead of any string', { type: 'string' }, { type: 'string', enum: ['a'] }, /listed values/],
    ['another type', { type: 'string' }, { type: 'number' }, /no longer accepts string/],
    ['integer instead of number', { type: 'number' }, { type: 'integer' }, /no longer accepts number/],
    ['another default', { type: 'integer', default: 1 }, { type: 'integer', default: 2 }, /default/],
    ['another pattern', { type: 'string', pattern: 'x' }, { type: 'string', pattern: 'y' }, /pattern/],
    [
      'an alternative less',
      { anyOf: [{ type: 'string' }, { type: 'null' }] },
      { type: 'string' },
      /alternative 2/,
    ],
    [
      'stricter items',
      { type: 'array', items: { type: 'string' } },
      { type: 'array', items: { type: 'string', maxLength: 3 } },
      /\[\]: maxLength/,
    ],
    [
      'closed objects',
      { type: 'object' },
      { type: 'object', additionalProperties: false },
      /other properties/,
    ],
    ['a keyword it does not know', { type: 'array' }, { type: 'array', uniqueItems: true }, /uniqueItems/],
  ];
  it.each(refused)('refuses %s', (_t, a, b, message) =>
    expect(inputBreaks(a, b).join('\n')).toMatch(message),
  );
});

describe('outputBreaks', () => {
  const base = object({ a: { type: 'string', enum: ['x'] } }, ['a']);
  it('allows new fields and new enum values', () => {
    expect(
      outputBreaks(base, object({ a: { type: 'string', enum: ['x', 'y'] }, b: {} }, ['a', 'b'])),
    ).toEqual([]);
  });
  it('refuses a removed, optional, nullable or retyped field', () => {
    expect(outputBreaks(base, object({}))).toEqual(['output.a: removed']);
    expect(outputBreaks(base, object({ a: { type: 'string' } }))).toEqual(['output.a: may now be missing']);
    expect(outputBreaks(base, object({ a: { type: ['string', 'null'] } }, ['a']))).toEqual([
      'output.a: may now be null',
    ]);
    expect(
      outputBreaks({ type: 'array', items: base }, { type: 'array', items: { type: 'number' } }),
    ).toEqual(['output[]: may now be number']);
    expect(outputBreaks(base, { anyOf: [base, { type: 'null' }] })).toHaveLength(1);
  });
});

it('strips texts but not a property that is called like one', () => {
  expect(
    stripText({ description: 'x', properties: { description: { type: 'string', title: 'y' } } }),
  ).toEqual({ properties: { description: { type: 'string' } } });
});
