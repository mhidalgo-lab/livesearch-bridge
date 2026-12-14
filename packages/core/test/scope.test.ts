// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import {
  type CommerceScope,
  customerGroupHash,
  ScopeSet,
  scopeHeaders,
  scopeProblems,
  withCustomerGroup,
} from '../src/index.ts';
import { testScope } from './harness/index.ts';

describe('scope', () => {
  it('hashes a numeric customer group with sha1 and keeps an existing hash', async () => {
    // sha1("0"): the NOT LOGGED IN group as storefronts send it.
    expect(await customerGroupHash('0')).toBe('b6589fc6ab0dc82cf12099d1c2d40ab994e8410c');
    const h = 'da4b9237bacccdf19c0760cab7aec4a8359010b0';
    expect(await customerGroupHash(h)).toBe(h);
    await expect(customerGroupHash('general')).rejects.toThrow(/customer group/);
  });

  it('sends exactly the scope headers, with the key only in X-Api-Key', async () => {
    const h = await scopeHeaders(testScope(), 'req-1');
    expect(Object.keys(h).sort()).toEqual(
      [
        'Accept',
        'Content-Type',
        'Magento-Customer-Group',
        'Magento-Environment-Id',
        'Magento-Store-Code',
        'Magento-Store-View-Code',
        'Magento-Website-Code',
        'User-Agent',
        'X-Api-Key',
        'X-Request-Id',
      ].sort(),
    );
  });

  it('validates codes and names', () => {
    expect(scopeProblems({ ...testScope(), storeCode: 'bad code!' })).toHaveLength(1);
    expect(scopeProblems({ ...testScope(), customerGroup: 'abc' })).toHaveLength(1);
    expect(scopeProblems(testScope())).toEqual([]);
  });

  it('refuses unknown scope names with the valid ones as hint', () => {
    const set = new ScopeSet([testScope()]);
    expect(() => set.get('nope')).toThrow(/no scope named/);
    expect(set.get().name).toBe('default');
  });

  it('overrides the customer group per call', () => {
    expect((withCustomerGroup(testScope(), '2') as CommerceScope).customerGroup).toBe('2');
    expect(() => withCustomerGroup(testScope(), 'x')).toThrow();
  });

  it('never exposes the key through JSON or string conversion', () => {
    const s = testScope();
    expect(JSON.stringify(s)).not.toContain('lb-test-public-api-key');
    expect(String(s.apiKey)).toBe('[REDACTED]');
  });
});
