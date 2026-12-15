// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { buildScript, ciBlocks, fencedBlocks, missingSteps, REQUIRED } from '../check-self-hosting.ts';

const GUIDE = readFileSync(
  fileURLToPath(new URL('../../docs/guide/self-hosting.md', import.meta.url)),
  'utf8',
);

describe('check-self-hosting', () => {
  const sample = [
    'text',
    '```sh ci',
    'echo one',
    '```',
    '```sh',
    'echo not checked',
    '```',
    '```yaml',
    'a: 1',
    '```',
  ].join('\n');

  it('finds fenced blocks with their language, flags and line', () => {
    expect(fencedBlocks(sample).map((b) => [b.line, b.lang, b.flags])).toEqual([
      [2, 'sh', ['ci']],
      [5, 'sh', []],
      [8, 'yaml', []],
    ]);
  });

  it('runs only the blocks marked ci, in order, in one shell that stops at the first failure', () => {
    const blocks = ciBlocks(sample);
    expect(blocks.map((b) => b.code)).toEqual(['echo one']);
    const script = buildScript(blocks);
    expect(script).toContain('set -euo pipefail');
    expect(script).toContain('__BLOCK=2');
    expect(script).not.toContain('not checked');
  });

  it('reports a guide whose checked blocks lost a step', () => {
    expect(missingSteps(ciBlocks(sample))).toEqual(REQUIRED);
  });

  it('the real guide covers key generation, init, a credential from stdin, serve, health, backup and rotation', () => {
    expect(ciBlocks(GUIDE).length).toBeGreaterThanOrEqual(8);
    expect(missingSteps(ciBlocks(GUIDE))).toEqual([]);
  });

  it('never puts a secret on a command line in a checked block', () => {
    for (const b of ciBlocks(GUIDE))
      expect(b.code).not.toMatch(/--(key|token|api-key|password|secret|master-key)(\s|=)/);
  });
});
