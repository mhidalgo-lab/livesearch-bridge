// SPDX-License-Identifier: Apache-2.0
// The public contract (ADR-0027): this build against test/fixtures/contract.json, which is what the last change that
// touched the contract recorded. `pnpm contract:update` records additions; it refuses a break unless `--breaking`.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  CORE_TOOLS,
  DEPRECATED_CONFIG,
  type DeprecatedConfig,
  deprecationProblems,
  VERSION,
} from '@livesearch-bridge/core';
import { beforeAll, describe, expect, it } from 'vitest';
import { type Contract, contractBreaks, currentContract } from './surface.ts';

const FILE = fileURLToPath(new URL('../fixtures/contract.json', import.meta.url));
const mode = process.env['CONTRACT_UPDATE'];

let now: Contract;
let recorded: Contract;
beforeAll(async () => {
  now = await currentContract();
  if (mode !== undefined) {
    const breaks = existsSync(FILE)
      ? contractBreaks(JSON.parse(readFileSync(FILE, 'utf8')) as Contract, now)
      : [];
    if (breaks.length > 0 && mode !== 'breaking')
      throw new Error(
        `Not recorded, this breaks the public contract (docs/guide/versioning.md):\n${breaks.join('\n')}\nIf it is meant (from 1.0: only in a major version): pnpm contract:update --breaking`,
      );
    writeFileSync(FILE, `${JSON.stringify(now, null, 1)}\n`);
  }
  recorded = JSON.parse(readFileSync(FILE, 'utf8')) as Contract;
});

/** Is the deprecated name still accepted? */
function accepted(c: Contract, e: DeprecatedConfig): boolean {
  if (e.kind === 'env')
    return ['stdioSettings', 'serveSettings', 'workerSettings', 'commandSettings'].some((k) =>
      c.names[k]?.includes(e.name),
    );
  if (e.kind === 'yaml') return c.names['yamlKeys']?.includes(e.name) === true;
  return c.names['commands']?.some((x) => x.endsWith(` --${e.name}`)) === true;
}

describe('public contract', () => {
  it('breaks nothing that is recorded', () => {
    expect(contractBreaks(recorded, now)).toEqual([]);
  });

  it('is recorded in full (after an addition, run pnpm contract:update and commit the file)', () => {
    expect(now).toEqual(recorded);
  });

  it('observes the result of every tool', () => {
    expect(Object.keys(now.toolOutput)).toEqual(CORE_TOOLS.map((t) => t.name).sort());
    for (const [tool, seen] of Object.entries(now.toolOutput))
      expect(Object.keys(seen).length, tool).toBeGreaterThan(0);
  });

  it('notices what goes missing or gets stricter in each part', () => {
    // biome-ignore lint/suspicious/noExplicitAny: the edits below reach into any part of the document
    type Editable = any;
    const after = (edit: (c: Editable) => void): string => {
      const c: Editable = structuredClone(recorded);
      edit(c);
      return contractBreaks(recorded, c as Contract).join('\n');
    };
    expect(after((c) => delete c.tools.search_products)).toContain('tool search_products: removed');
    expect(after((c) => delete c.tools.search_products.input.properties.phrase)).toContain('phrase: removed');
    expect(after((c) => (c.tools.search_products.kind = 'write'))).toContain('kind: changed');
    expect(after((c) => delete c.toolOutput.search_products.items)).toContain('items: removed');
    expect(after((c) => c.toolOutput.search_products.items.push('null'))).toContain('may now be null');
    expect(after((c) => delete c.prompts['investigate-facet'])).toContain('prompt investigate-facet');
    expect(after((c) => delete c.adminApi['GET /me'])).toContain('GET /me: removed');
    expect(after((c) => delete c.adminApi['GET /me'].responses['200'].properties.user)).toContain(
      'user: removed',
    );
    expect(after((c) => c.adminApi['POST /users'].request.required.push('email'))).toContain(
      'email: now required',
    );
    expect(after((c) => (c.remoteExitCodes.notFound = 9))).toContain('notFound');
    expect(after((c) => c.defaultGroups.pop())).toContain('groups served by default');
    for (const [name, list] of Object.entries(recorded.names))
      expect(
        after((c) => c.names[name].shift()),
        name,
      ).toContain(`${list[0]} removed`);
  });

  it('keeps every deprecated name working until its release, and drops it then', () => {
    expect(deprecationProblems(DEPRECATED_CONFIG, VERSION)).toEqual([]);
    expect(DEPRECATED_CONFIG.filter((e) => !accepted(now, e))).toEqual([]);
    const entry = (kind: DeprecatedConfig['kind'], name: string) => ({ kind, name }) as DeprecatedConfig;
    expect(accepted(now, entry('env', 'LB_CACHE'))).toBe(true);
    expect(accepted(now, entry('yaml', 'scopes.*.apiKey'))).toBe(true);
    expect(accepted(now, entry('flag', 'batch-size'))).toBe(true);
    expect(accepted(now, entry('env', 'LB_GONE'))).toBe(false);
  });
});
