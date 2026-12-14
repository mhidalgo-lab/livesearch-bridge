// SPDX-License-Identifier: Apache-2.0
// Regression tests for findings of the phase 2 code review and security audit.
import { describe, expect, it } from 'vitest';
import { ResponseCache, systemClock } from '../src/index.ts';
import { resolveInTree } from '../src/livesearch/categories.ts';
import { FakeLiveSearch } from './harness/index.ts';
import { connect } from './helpers.ts';

const cache = () => new ResponseCache({ maxEntries: 100, maxBytes: 128 * 1024 * 1024, clock: systemClock });
const node = (path: string, name: string) => ({
  id: path,
  name,
  path,
  level: 2,
  parentId: '1',
  position: 1,
  roles: '',
});

describe('review fixes', () => {
  it('runs every query on a repeated check when the cache answers', async () => {
    const t = await connect(new FakeLiveSearch(), { responseCache: cache() });
    const queries = Array.from({ length: 20 }, (_, i) => ({ phrase: `tent ${i % 5}` }));
    await t.call('check_search_queries', { queries });
    const again = await t.call('check_search_queries', { queries });
    expect(again.text).not.toMatch(/not run/);
  });

  it('never swaps a path-shaped category for a loosely similar one', () => {
    const nodes = [node('shop/family-tents', 'Family Tents')];
    expect(resolveInTree(nodes, 'outdoor/tents')).toMatchObject({ how: 'as-given', path: 'outdoor/tents' });
    expect(resolveInTree(nodes, 'tent')).toMatchObject({ how: 'partial', path: 'shop/family-tents' });
  });

  it('resolves a long value over a large tree quickly', () => {
    const nodes = Array.from({ length: 50_000 }, (_, i) => node(`c${i}`, `Category ${i}`));
    const started = performance.now();
    for (let i = 0; i < 20; i++) expect(() => resolveInTree(nodes, 'ﷺ'.repeat(250))).toThrow();
    expect(performance.now() - started).toBeLessThan(3_000);
  });

  it('checks the connection upstream even when a probe is cached', async () => {
    const fake = new FakeLiveSearch();
    const t = await connect(fake, { responseCache: cache() });
    await t.call('whoami', {});
    await t.call('whoami', {});
    expect(fake.requests.filter((r) => r.operationName === 'LbProductProbe')).toHaveLength(2);
  });

  it('does not reuse a response that came with warnings', async () => {
    const fake = new FakeLiveSearch();
    const t = await connect(fake, { responseCache: cache() });
    // ECO-NOVIEW (no catalog view data) comes back with a valueCompletion warning.
    await t.call('search_products', { phrase: '' });
    await t.call('search_products', { phrase: '' });
    const searches = fake.requests.filter((r) => r.operationName === 'LbProductSearch');
    expect(searches.length).toBe(2);
  });
});
