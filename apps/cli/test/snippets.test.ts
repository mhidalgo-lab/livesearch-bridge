// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { agentPluginMcpJson, pluginLaunchScript, pluginMcpJson } from '../src/plugin-mcp.ts';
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

  it('start the installed program, never npx', () => {
    for (const c of CLIENTS) expect(snippet(c)).not.toContain('npx');
  });
});

describe('committed plugin files', () => {
  it('match the generators for the current version', () => {
    expect(readFileSync(new URL('plugins/livesearch-bridge/.mcp.json', root), 'utf8')).toBe(pluginMcpJson());
    expect(readFileSync(new URL('plugins/livesearch-bridge/launch.mjs', root), 'utf8')).toBe(
      pluginLaunchScript(version),
    );
    expect(readFileSync(new URL('mcp.json', root), 'utf8')).toBe(agentPluginMcpJson(version));
  });

  it('do not let npx start in the open folder', () => {
    const open = JSON.parse(agentPluginMcpJson(version)) as { mcpServers: { livesearch: { cwd: string } } };
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the client fills it in.
    expect(open.mcpServers.livesearch.cwd).toBe('${PLUGIN_ROOT}');
  });
});
