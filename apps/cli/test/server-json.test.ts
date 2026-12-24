// SPDX-License-Identifier: Apache-2.0
// The MCP Registry entry (server.json) against the configuration it describes and the registry's own limits.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { SERVER_ENVIRONMENT } from '../../../scripts/server-environment.ts';
import { ENV_KEYS, loadConfig } from '../src/config.ts';

const read = (path: string) => readFileSync(new URL(`../../../${path}`, import.meta.url), 'utf8');
const server = JSON.parse(read('server.json')) as { name: string; title: string; description: string };
const required = { LB_ENVIRONMENT_ID: 'env-id-for-tests', LB_API_KEY: 'lb-test-key-0001' };
const noFile = () => {
  throw new Error('no file expected');
};

describe('server.json', () => {
  it('names the package that claims it, within the registry limits', () => {
    const { mcpName } = JSON.parse(read('apps/cli/package.json')) as { mcpName: string };
    expect(server.name).toBe(mcpName);
    expect(server.title.length).toBeLessThanOrEqual(100);
    expect(server.description.length).toBeLessThanOrEqual(100);
  });

  it('lists only settings the stdio server knows and the guide documents', () => {
    const guide = read('docs/guide/configuration.md');
    for (const { name } of SERVER_ENVIRONMENT) {
      expect(ENV_KEYS as readonly string[]).toContain(name);
      expect(guide).toContain(`\`${name}\``);
    }
  });

  it('marks every key as a secret', () => {
    for (const v of SERVER_ENVIRONMENT) expect(v.isSecret === true).toBe(/_API_KEY$/.test(v.name));
  });

  it('starts when a client sends every default, with the configuration of a client that sends none', () => {
    const defaults = Object.fromEntries(
      SERVER_ENVIRONMENT.flatMap((v) => (v.default === undefined ? [] : [[v.name, v.default]])),
    );
    expect(JSON.stringify(loadConfig({ ...required, ...defaults }, noFile))).toBe(
      JSON.stringify(loadConfig(required, noFile)),
    );
  });

  it('starts when a client sends the optional settings empty', () => {
    const empty = Object.fromEntries(
      SERVER_ENVIRONMENT.filter((v) => !v.isRequired).map((v) => [v.name, '']),
    );
    expect(loadConfig({ ...empty, ...required }, noFile).kind).toBe('ready');
  });
});
