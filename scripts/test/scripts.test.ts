// SPDX-License-Identifier: Apache-2.0
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { readonlyFetch } from '../../live/readonly-fetch.ts';
import { findHits, loadTerms } from '../check-denylist.ts';
import { route } from '../evals/router.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const node = (script: string, ...args: string[]) =>
  execFileSync(process.execPath, [script, ...args], { cwd: ROOT, encoding: 'utf8' });

describe('check-denylist', () => {
  it('finds terms case-insensitively in text and file names, without printing them', () => {
    const hits = findHits(
      [
        { path: 'docs/a.md', text: 'line one\nmentions SecretClient here' },
        { path: 'secretclient-notes.md', text: '' },
        { path: 'clean.md', text: 'nothing' },
      ],
      ['secretclient'],
    );
    expect(hits).toEqual([
      'docs/a.md:2: matches denylist term #1',
      'secretclient-notes.md: file name matches denylist term #1',
    ]);
    expect(hits[0]).not.toMatch(/secretclient/i);
  });

  it('reads comma-separated terms from LB_DENYLIST', () => {
    expect(loadTerms({ LB_DENYLIST: ' Foo , bar,' })).toEqual(expect.arrayContaining(['foo', 'bar']));
  });
});

describe('repository checks pass', () => {
  it('runtime imports, SPDX headers, workflows, version sync, tool reference', () => {
    for (const s of [
      'scripts/check-runtime-imports.ts',
      'scripts/check-spdx.ts',
      'scripts/check-workflows.ts',
    ])
      node(s);
    node('scripts/release.ts', 'sync-version', '--check');
    node('scripts/tool-reference.ts', '--check');
  });
});

describe('router eval', () => {
  it('meets the recorded baseline', () => {
    expect(node('scripts/evals/run-router.ts')).toMatch(/^router: top1/);
  });

  it('is deterministic', () => {
    expect(route('why is SKU X missing from search')).toEqual(route('why is SKU X missing from search'));
  });
});

describe('live read-only fetch', () => {
  const ok = async () => new Response('{}');
  const f = readonlyFetch(ok);
  const body = (query: string) => ({ method: 'POST', body: JSON.stringify({ query }) });

  it('allows queries to the fixed hosts only', async () => {
    await expect(
      f('https://catalog-service-sandbox.adobe.io/graphql', body('query Q { a }')),
    ).resolves.toBeInstanceOf(Response);
    await expect(f('https://evil.example/graphql', body('query Q { a }'))).rejects.toThrow(/allowlist/);
    await expect(
      f('https://catalog-service-sandbox.adobe.io/graphql', body('mutation M { a }')),
    ).rejects.toThrow(/queries/);
    await expect(f('https://catalog-service-sandbox.adobe.io/graphql', { method: 'GET' })).rejects.toThrow(
      /POST/,
    );
  });
});
