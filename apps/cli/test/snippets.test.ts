// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { agentPluginMcpJson, pluginMcpJson } from '../src/plugin-mcp.ts';
import { CLIENTS, snippet } from '../src/snippets.ts';

const root = new URL('../../../', import.meta.url);
const version = (
  JSON.parse(readFileSync(new URL('apps/cli/package.json', root), 'utf8')) as { version: string }
).version;

describe('client snippets', () => {
  it('never contain a key, only placeholders', () => {
    for (const c of CLIENTS) {
      const s = snippet(c);
      expect(s).toContain('livesearch-bridge');
      expect(s).toMatch(/<your-api-key>|\$\{input:lb-api-key\}/);
    }
  });
});

describe('committed plugin files', () => {
  it('match the generators for the current version', () => {
    expect(readFileSync(new URL('plugins/livesearch-bridge/.mcp.json', root), 'utf8')).toBe(
      pluginMcpJson(version),
    );
    expect(readFileSync(new URL('mcp.json', root), 'utf8')).toBe(agentPluginMcpJson(version));
  });
});
