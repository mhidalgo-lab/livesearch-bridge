// SPDX-License-Identifier: Apache-2.0
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { bindingHash, decodeCursor, encodeCursor, LbError } from '../src/index.ts';

describe('cursor', () => {
  it('round-trips and is bound to the question', () => {
    const b = bindingHash({ tool: 't', phrase: 'tent' });
    const c = encodeCursor(2, 20, b);
    expect(decodeCursor(c, b)).toEqual({ page: 2, size: 20 });
    expect(() => decodeCursor(c, bindingHash({ tool: 't', phrase: 'stove' }))).toThrow(LbError);
  });

  it('binding is independent of key order', () => {
    expect(bindingHash({ a: 1, b: 2 })).toBe(bindingHash({ b: 2, a: 1 }));
  });

  it('refuses a cursor that holds JSON but not a cursor', () => {
    for (const body of ['null', '1', '"x"', '[]', 'true'])
      expect(() => decodeCursor(btoa(body).replaceAll('=', ''), 'x')).toThrow(LbError);
  });

  it('refuses arbitrary strings without throwing anything but LbError', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 200 }), (s) => {
        try {
          decodeCursor(s, 'x');
        } catch (e) {
          return e instanceof LbError;
        }
        return false;
      }),
      { seed: 20261209, numRuns: 300 },
    );
  });
});
