// SPDX-License-Identifier: Apache-2.0
// Deprecated settings (ADR-0027) are announced by every way to start: stdio, serve, doctor and the management commands.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLogger, type DeprecatedConfig } from '@livesearch-bridge/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.ts';
import { main } from '../src/main.ts';
import { startServe } from '../src/serve.ts';
import { loadServeConfig } from '../src/serve-config.ts';
import { startStdio } from '../src/stdio.ts';

const BASE = { LB_ENVIRONMENT_ID: 'lb-test-0000-env', LB_API_KEY: 'lb-test-public-api-key-0001' };
const entry = (kind: DeprecatedConfig['kind'], name: string): DeprecatedConfig => ({
  kind,
  name,
  replacement: 'something new',
  deprecatedIn: '1.1.0',
  removedIn: '2.0.0',
  docs: 'docs/guide/upgrading.md',
});
const deprecated = [
  entry('env', 'LB_API_KEY'),
  entry('env', 'LB_MASTER_KEY'),
  entry('yaml', 'scopes.*.apiKey'),
  entry('flag', 'remote'),
];

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'lb-deprecated-'));
});
afterAll(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

const capture = () => {
  const lines: string[] = [];
  const logger = createLogger({ level: 'info', sink: (l) => lines.push(l) });
  const warnings = () =>
    lines
      .map((l) => JSON.parse(l) as { level: string; msg: string })
      .filter((l) => l.msg.includes('deprecated'));
  return { lines, logger, warnings };
};

describe('deprecated settings', () => {
  it('are found in the environment and the file, by name', () => {
    expect(loadConfig(BASE, undefined, { deprecated }).deprecations).toHaveLength(1);
    // Setup mode too.
    expect(loadConfig({ LB_API_KEY: BASE.LB_API_KEY }, undefined, { deprecated })).toMatchObject({
      kind: 'setup',
      deprecations: [expect.stringContaining('LB_API_KEY is deprecated')],
    });
    const file = 'scopes:\n  a:\n    environmentId: lb-test-0000-env\n    apiKey: ${MY_KEY}\n';
    const env = { LB_CONFIG: 'x.yaml', MY_KEY: BASE.LB_API_KEY };
    const fromFile = loadConfig(env, () => file, { deprecated });
    expect(fromFile.deprecations).toEqual([expect.stringContaining('scopes.*.apiKey is deprecated')]);
    expect(JSON.stringify(fromFile.deprecations)).not.toContain(BASE.LB_API_KEY);
    expect(loadConfig(BASE).deprecations).toEqual([]);
  });

  it('are logged once when stdio starts', async () => {
    const { lines, logger, warnings } = capture();
    await startStdio(loadConfig(BASE, undefined, { deprecated }), { logger }).close();
    expect(warnings()).toEqual([
      expect.objectContaining({ level: 'warn', msg: expect.stringContaining('LB_API_KEY is deprecated') }),
    ]);
    expect(lines.join()).not.toContain(BASE.LB_API_KEY);
  });

  it('are logged once when serve starts', async () => {
    const { lines, logger, warnings } = capture();
    const key = Buffer.alloc(32, 7).toString('base64');
    const env = { LB_MASTER_KEY: key, LB_DB_PATH: join(dir, 'serve.db') };
    const config = loadServeConfig(env, undefined, undefined, deprecated);
    const server = await startServe({ ...config, port: 0 }, { logger, handleSignals: false });
    await server.close();
    expect(warnings()).toEqual([
      expect.objectContaining({ level: 'warn', msg: expect.stringContaining('LB_MASTER_KEY is deprecated') }),
    ]);
    expect(lines.join()).not.toContain(key);
  });

  it('are lines of doctor, also before setup is complete; options warn on stderr', async () => {
    const out: string[] = [];
    const err: string[] = [];
    const io = {
      env: { LB_API_KEY: BASE.LB_API_KEY },
      out: (t: string) => out.push(t),
      err: (t: string) => err.push(t),
    };
    expect(await main(['doctor'], io, deprecated)).toBe(1);
    expect(out.filter((l) => l.startsWith('Deprecated: '))).toEqual([
      expect.stringContaining('LB_API_KEY is deprecated'),
    ]);
    expect(err.join()).not.toContain('is deprecated');
    expect(await main(['doctor', '--remote'], { ...io, env: {} }, deprecated)).toBe(2);
    expect(err.join('\n')).toContain('Warning: The option --remote is deprecated');
    err.length = 0;
    await main(['doctor', '--remote'], io, deprecated);
    expect(err.join('\n')).toContain('LB_API_KEY is deprecated');
    expect([...out, ...err].join('\n')).not.toContain(BASE.LB_API_KEY);
  });

  it('warn on stderr for the management commands', async () => {
    const err: string[] = [];
    const env = { LB_MASTER_KEY: 'not-a-key-value' };
    await main(
      ['admin', 'users', 'list'],
      { env, out: () => undefined, err: (t) => err.push(t) },
      deprecated,
    );
    expect(err[0]).toContain('Warning: The setting LB_MASTER_KEY is deprecated');
    expect(err.join()).not.toContain('not-a-key-value');
  });
});
