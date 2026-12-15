// SPDX-License-Identifier: Apache-2.0
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { liveSettings } from '../../live/env.ts';
import { readonlyFetch } from '../../live/readonly-fetch.ts';
import { endpointFor } from '../../packages/core/src/index.ts';
import { findHits, loadTerms } from '../check-denylist.ts';
import { dockerTags, parseReleased } from '../docker-tags.ts';
import { route } from '../evals/router.ts';
import { decide, type ReleaseState } from '../release-plan.ts';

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
    execFileSync(process.execPath, ['--conditions=source', 'scripts/admin-openapi.ts', '--check'], {
      cwd: ROOT,
      encoding: 'utf8',
    });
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

describe('live settings', () => {
  const base = { LB_LIVE_ENVIRONMENT_ID: 'env', LB_LIVE_API_KEY: 'key' };

  it('accepts case and whitespace variations, and defaults blanks', () => {
    const s = liveSettings({ ...base, LB_LIVE_ENVIRONMENT: ' Sandbox\r', LB_LIVE_STORE_CODE: '' });
    expect(s?.scope.environment).toBe('sandbox');
    expect(s?.scope.storeCode).toBe('main_website_store');
  });

  it('refuses an unknown environment or API with a clear message', () => {
    expect(() => liveSettings({ ...base, LB_LIVE_ENVIRONMENT: 'prod' })).toThrow(
      /LB_LIVE_ENVIRONMENT must be one of production, sandbox/,
    );
    expect(() => liveSettings({ ...base, LB_LIVE_API: 'graphql' })).toThrow(/LB_LIVE_API must be one of/);
  });

  it('endpointFor never returns undefined', () => {
    expect(() => endpointFor('search', 'staging' as never)).toThrow(/No Live Search endpoint/);
  });
});

describe('release plan', () => {
  const done: ReleaseState = {
    pendingChangesets: 0,
    version: '0.1.0',
    onNpm: true,
    githubRelease: true,
    inRegistry: true,
  };

  it('versions first while changesets are pending', () => {
    expect(decide({ ...done, pendingChangesets: 1 })).toBe('version');
  });

  it('never publishes 0.0.0', () => {
    expect(decide({ ...done, version: '0.0.0', onNpm: false })).toBe('none');
  });

  it('publishes until npm, the GitHub Release and the registry all have the version', () => {
    expect(decide(done)).toBe('none');
    expect(decide({ ...done, onNpm: false })).toBe('publish');
    // After approving the staged version on npm, a rerun still finishes the release.
    expect(decide({ ...done, githubRelease: false, inRegistry: false })).toBe('publish');
    expect(decide({ ...done, inRegistry: false })).toBe('publish');
  });

  it('treats a check that could not run as not done', () => {
    expect(decide({ ...done, githubRelease: undefined })).toBe('publish');
  });
});

describe('docker-tags', () => {
  it('tags the highest release with X.Y.Z, X.Y and latest', () => {
    expect(dockerTags('0.3.0', ['v0.1.0', 'v0.2.0'])).toEqual(['0.3.0', '0.3', 'latest']);
    expect(dockerTags('0.1.0', [])).toEqual(['0.1.0', '0.1', 'latest']);
    expect(dockerTags('0.3.0', ['0.3.0', '0.2.0'])).toEqual(['0.3.0', '0.3', 'latest']);
  });
  it('never moves latest or X.Y backwards', () => {
    expect(dockerTags('0.2.1', ['0.2.0', '0.3.0'])).toEqual(['0.2.1', '0.2']);
    expect(dockerTags('0.2.1', ['0.2.2', '0.3.0'])).toEqual(['0.2.1']);
    expect(dockerTags('1.0.0', ['0.9.9', '1.0.1'])).toEqual(['1.0.0']);
    expect(dockerTags('0.9.0', ['0.10.0'])).toEqual(['0.9.0', '0.9']);
  });
  it('compares numerically, not as text', () => {
    expect(dockerTags('0.10.0', ['0.9.0', '0.2.0'])).toEqual(['0.10.0', '0.10', 'latest']);
  });
  it('gives a prerelease only its exact tag and ignores prereleases when ranking', () => {
    expect(dockerTags('1.0.0-rc.1', ['0.9.0'])).toEqual(['1.0.0-rc.1']);
    expect(dockerTags('0.9.1', ['0.9.0', '1.0.0-rc.1'])).toEqual(['0.9.1', '0.9', 'latest']);
  });
  it('reads the npm version list (array, single string or lines), so unpublished tags never rank', () => {
    const live = parseReleased('["0.1.0","0.2.0","0.3.0-rc.1"]\n');
    expect(live).toEqual(['0.1.0', '0.2.0', '0.3.0-rc.1']);
    expect(dockerTags('0.2.1', live)).toEqual(['0.2.1', '0.2', 'latest']);
    expect(parseReleased('"0.1.0"')).toEqual(['0.1.0']);
    expect(parseReleased('v0.1.0\nv0.2.0\n')).toEqual(['v0.1.0', 'v0.2.0', '']);
    expect(dockerTags('0.1.0', parseReleased('"0.1.0"'))).toEqual(['0.1.0', '0.1', 'latest']);
  });
  it('refuses a malformed version', () => {
    expect(() => dockerTags('latest', [])).toThrow();
    expect(() => dockerTags('1.0.0; rm -rf /', [])).toThrow();
  });
});
