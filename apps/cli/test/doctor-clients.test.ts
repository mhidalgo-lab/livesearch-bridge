// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import {
  checkLocal,
  type Env,
  type Fs,
  inspectEntry,
  parseJsonc,
  pinnedVersion,
} from '../src/doctor-clients.ts';
import { main } from '../src/main.ts';

const SECRET = 'lb-test-secret-key-9999';
const ENV: Env = { cwd: '/work/shop', home: '/home/u', platform: 'linux' };

function fakeFs(files: Record<string, string>): Fs {
  return {
    readText: (p) => files[p],
    list: (p) => {
      const prefix = p.endsWith('/') ? p : `${p}/`;
      return [
        ...new Set(
          Object.keys(files)
            .filter((f) => f.startsWith(prefix))
            .map((f) => f.slice(prefix.length).split('/')[0] as string),
        ),
      ];
    },
  };
}

const entry = (over: Record<string, unknown> = {}) => ({
  command: 'npx',
  args: ['-y', 'livesearch-bridge@0.1.0'],
  env: { LB_ENVIRONMENT_ID: 'lb-env-1', LB_API_KEY: SECRET },
  ...over,
});

describe('doctor: client configuration files', () => {
  it('reads files with a byte order mark, comments and trailing commas', () => {
    expect(parseJsonc('\uFEFF{ // c\n "a": "x // not a comment", /* b */ "b": [1, 2,], }')).toEqual({
      a: 'x // not a comment',
      b: [1, 2],
    });
    const fs = fakeFs({
      '/work/shop/.vscode/mcp.json': `\uFEFF{\n  // ours\n  "servers": { "livesearch": ${JSON.stringify(entry())}, },\n}`,
    });
    expect(checkLocal(fs, ENV, '0.1.0').lines.join('\n')).toContain('entry "livesearch"');
  });

  it('says when unreadable files may hide an entry', () => {
    const fs = fakeFs({ '/work/shop/.mcp.json': '{ not json' });
    const text = checkLocal(fs, ENV, '0.1.0').lines.join('\n');
    expect(text).toMatch(/could not be read/);
    expect(text).not.toMatch(/ignore this/);
  });

  it('never echoes control characters or odd pinned versions from a client file', () => {
    const fs = fakeFs({
      '/work/shop/.mcp.json': JSON.stringify({
        mcpServers: { 'live\u001b[2Jsearch': entry({ args: ['livesearch-bridge@\u001b[2Jx'] }) },
      }),
    });
    const text = checkLocal(fs, ENV, '0.1.0').lines.join('\n');
    expect(text).not.toContain('\u001b');
    expect(text).toContain('pinned to unrecognised');
  });

  it('marks ${VAR} references as references', () => {
    const r = inspectEntry(
      'livesearch',
      entry({ env: { LB_ENVIRONMENT_ID: 'x', LB_API_KEY: '${LB_API_KEY}' } }),
    );
    expect(r.apiKey).toMatch(/reference/);
  });

  it('reports entries without ever printing a value', () => {
    const fs = fakeFs({
      '/work/shop/.mcp.json': JSON.stringify({ mcpServers: { livesearch: entry() } }),
      '/home/u/.config/Claude/claude_desktop_config.json': JSON.stringify({
        mcpServers: { other: { command: 'x' } },
      }),
    });
    const r = checkLocal(fs, ENV, '0.1.0');
    const text = r.lines.join('\n');
    expect(text).toContain('Claude Code (project): /work/shop/.mcp.json: entry "livesearch"');
    expect(text).toContain('LB_ENVIRONMENT_ID set, LB_API_KEY set, pinned to 0.1.0');
    expect(text).toContain('Claude Desktop');
    expect(text).toContain('no livesearch-bridge entry');
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain('lb-env-1');
    expect(r.warnings).toBe(0);
  });

  it('warns about a wrong command, a missing key and a pinned version that differs', () => {
    const fs = fakeFs({
      '/work/shop/.mcp.json': JSON.stringify({
        mcpServers: {
          a: entry({ command: 'python', args: ['livesearch-bridge'] }),
          b: entry({ env: { LB_ENVIRONMENT_ID: 'x' }, args: ['-y', 'livesearch-bridge@0.0.9'] }),
        },
      }),
    });
    const r = checkLocal(fs, ENV, '0.1.0');
    const text = r.lines.join('\n');
    expect(text).toMatch(/unexpected command "python"/);
    expect(text).toMatch(/LB_API_KEY is not set/);
    expect(text).toMatch(/the pinned version is 0\.0\.9, this package is 0\.1\.0/);
    expect(r.warnings).toBe(3);
  });

  it('finds VS Code servers, per-project Claude Code servers and says when none exist', () => {
    const fs = fakeFs({
      '/work/shop/.vscode/mcp.json': JSON.stringify({ servers: { ls: entry() } }),
      '/home/u/.claude.json': JSON.stringify({
        projects: { '/work/shop': { mcpServers: { livesearch: entry() } } },
      }),
    });
    const text = checkLocal(fs, ENV, '0.1.0').lines.join('\n');
    expect(text).toContain('VS Code (workspace)');
    expect(text).toContain('entry "livesearch (this project)"');
    expect(text).toContain('Several entries found');
    expect(checkLocal(fakeFs({}), ENV, '0.1.0').lines.join('\n')).toContain(
      'No livesearch-bridge entry found',
    );
  });

  it('skips files that are not JSON without echoing them', () => {
    const fs = fakeFs({ '/work/shop/.mcp.json': `{ "LB_API_KEY": "${SECRET}", oops` });
    const text = checkLocal(fs, ENV, '0.1.0').lines.join('\n');
    expect(text).toContain('not valid JSON, skipped');
    expect(text).not.toContain(SECRET);
  });

  it('compares an installed plugin with the package version', () => {
    const manifest = (version: string) => JSON.stringify({ name: 'livesearch-bridge', version });
    const old = checkLocal(
      fakeFs({
        '/home/u/.claude/plugins/cache/m/livesearch-bridge/0.0.9/.claude-plugin/plugin.json':
          manifest('0.0.9'),
      }),
      ENV,
      '0.1.0',
    );
    expect(old.lines.join('\n')).toMatch(/the Claude Code plugin is 0\.0\.9, this package is 0\.1\.0/);
    expect(old.warnings).toBe(1);
    const same = checkLocal(
      fakeFs({
        '/home/u/.claude/plugins/cache/m/livesearch-bridge/0.1.0/.claude-plugin/plugin.json':
          manifest('0.1.0'),
      }),
      ENV,
      '0.1.0',
    );
    expect(same.warnings).toBe(0);
  });

  it('reads pins and accepts an LB_CONFIG file instead of inline settings', () => {
    expect(pinnedVersion(['-y', 'livesearch-bridge@1.2.3'])).toBe('1.2.3');
    expect(pinnedVersion(['-y', 'livesearch-bridge'])).toBeUndefined();
    expect(
      inspectEntry('ls', { command: 'npx', args: ['livesearch-bridge'], env: { LB_CONFIG: '/x.yaml' } })
        .problems,
    ).toEqual([]);
  });

  it('checks the optimizer settings instead of the data space and key for LB_API=optimizer', () => {
    const entry = (env: Record<string, string>) => ({ command: 'npx', args: ['livesearch-bridge'], env });
    const ok = inspectEntry(
      'ls',
      entry({ LB_API: 'optimizer', LB_OPTIMIZER_TENANT_ID: 't', LB_OPTIMIZER_VIEW_ID: 'v' }),
    );
    expect(ok.problems).toEqual([]);
    const bad = inspectEntry('ls', entry({ LB_API: 'optimizer', LB_API_KEY: 'k' }));
    expect(bad.problems.join('\n')).toMatch(/LB_OPTIMIZER_TENANT_ID is not set/);
    expect(bad.problems.join('\n')).toMatch(/LB_OPTIMIZER_VIEW_ID is not set/);
    expect(bad.problems.join('\n')).toMatch(/takes no key/);
    expect(JSON.stringify(bad)).not.toContain('"k"');
  });

  it('runs first in `doctor`, even when the server is not configured', async () => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await main(['doctor'], { env: {}, out: (t) => out.push(t), err: (t) => err.push(t) });
    expect(code).toBe(1);
    expect(out.join('\n')).toContain('MCP client configuration');
    expect(err.join('\n')).toMatch(/Not configured/);
  });
});
