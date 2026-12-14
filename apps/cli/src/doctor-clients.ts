// SPDX-License-Identifier: Apache-2.0
// `livesearch-bridge doctor`, local part: which MCP client configuration files mention this server, and whether the
// Claude Code plugin matches the running package version. Read-only. The files may hold API keys: this module reports
// names and whether a setting is present, never a value (not even a prefix), and never the raw text of a file.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export interface Fs {
  readText(path: string): string | undefined;
  /** Sub-directory and file names, or an empty list. */
  list(path: string): string[];
}

export const nodeFs: Fs = {
  readText(path) {
    try {
      if (!existsSync(path) || statSync(path).size > 1_000_000) return undefined;
      return readFileSync(path, 'utf8');
    } catch {
      return undefined;
    }
  },
  list(path) {
    try {
      return readdirSync(path);
    } catch {
      return [];
    }
  },
};

export interface Env {
  readonly cwd: string;
  readonly home: string;
  readonly platform: NodeJS.Platform;
  readonly appData?: string | undefined;
}

export function nodeEnv(env: Readonly<Record<string, string | undefined>>): Env {
  return { cwd: process.cwd(), home: homedir(), platform: process.platform, appData: env['APPDATA'] };
}

/** A place a client keeps MCP servers: the file, the client's name and where the servers sit in the JSON. */
interface Candidate {
  readonly client: string;
  readonly path: string;
  readonly key: 'mcpServers' | 'servers';
  /** Claude Code's user file also keeps per-project servers under `projects[cwd]`. */
  readonly projectScoped?: boolean;
}

export function candidates(e: Env): Candidate[] {
  const j = (...p: string[]) => join(...p);
  const desktopDir =
    e.platform === 'darwin'
      ? j(e.home, 'Library', 'Application Support', 'Claude')
      : e.platform === 'win32'
        ? j(e.appData ?? j(e.home, 'AppData', 'Roaming'), 'Claude')
        : j(e.home, '.config', 'Claude');
  const codeUserDir =
    e.platform === 'darwin'
      ? j(e.home, 'Library', 'Application Support', 'Code', 'User')
      : e.platform === 'win32'
        ? j(e.appData ?? j(e.home, 'AppData', 'Roaming'), 'Code', 'User')
        : j(e.home, '.config', 'Code', 'User');
  return [
    { client: 'Claude Code (project)', path: j(e.cwd, '.mcp.json'), key: 'mcpServers' },
    { client: 'Claude Code (user)', path: j(e.home, '.claude.json'), key: 'mcpServers', projectScoped: true },
    { client: 'Claude Desktop', path: j(desktopDir, 'claude_desktop_config.json'), key: 'mcpServers' },
    { client: 'Cursor (project)', path: j(e.cwd, '.cursor', 'mcp.json'), key: 'mcpServers' },
    { client: 'Cursor (user)', path: j(e.home, '.cursor', 'mcp.json'), key: 'mcpServers' },
    { client: 'VS Code (workspace)', path: j(e.cwd, '.vscode', 'mcp.json'), key: 'servers' },
    { client: 'VS Code (user)', path: j(codeUserDir, 'mcp.json'), key: 'servers' },
  ];
}

const PACKAGE = 'livesearch-bridge';
const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** `1.2.3` from an `npx` argument such as `livesearch-bridge@1.2.3`; `undefined` when unpinned. */
export function pinnedVersion(args: readonly unknown[]): string | undefined {
  for (const a of args) {
    if (typeof a !== 'string') continue;
    const m = /^livesearch-bridge@(.+)$/.exec(a);
    if (m) return m[1];
  }
  return undefined;
}

export interface EntryReport {
  readonly name: string;
  readonly problems: string[];
  readonly pinned: string | undefined;
  readonly environmentId: 'set' | 'not set';
  readonly apiKey: 'set' | 'not set';
  /** `LB_API=optimizer` (a catalog view: tenant and view id instead of data space and key). */
  readonly optimizer?: { readonly tenantId: 'set' | 'not set'; readonly viewId: 'set' | 'not set' };
}

function nonEmpty(v: unknown): boolean {
  return typeof v === 'string' && v.trim() !== '';
}

/** Does this server entry run livesearch-bridge? By name, or by what it launches. */
function looksLikeOurs(name: string, entry: Record<string, unknown>): boolean {
  const args = Array.isArray(entry['args']) ? (entry['args'] as unknown[]) : [];
  const command = typeof entry['command'] === 'string' ? entry['command'] : '';
  return (
    name.toLowerCase().includes('livesearch') ||
    args.some((a) => typeof a === 'string' && (a === PACKAGE || a.startsWith(`${PACKAGE}@`))) ||
    /(^|[\\/])livesearch-bridge(\.cmd)?$/.test(command)
  );
}

export function inspectEntry(name: string, entry: Record<string, unknown>): EntryReport {
  const problems: string[] = [];
  const command = typeof entry['command'] === 'string' ? entry['command'] : undefined;
  const args = Array.isArray(entry['args']) ? (entry['args'] as unknown[]) : [];
  const env = isRecord(entry['env']) ? entry['env'] : {};
  if (command === undefined) {
    problems.push(
      typeof entry['url'] === 'string'
        ? 'it is a remote (url) entry; the stdio package needs a command'
        : 'no command',
    );
  } else {
    const base = command.split(/[\\/]/).pop() ?? command;
    const viaNpx = /^(npx|pnpx|bunx)(\.cmd)?$/.test(base) || (base === 'pnpm' && args[0] === 'dlx');
    const direct = /^livesearch-bridge(\.cmd)?$/.test(base);
    const viaNode = /^node(\.exe)?$/.test(base);
    if (viaNpx) {
      if (!args.some((a) => typeof a === 'string' && (a === PACKAGE || a.startsWith(`${PACKAGE}@`)))) {
        problems.push(`the command does not launch ${PACKAGE} (args lack the package name)`);
      }
    } else if (!direct && !viaNode) {
      problems.push(`unexpected command "${base.slice(0, 40)}": expected npx, a ${PACKAGE} binary or node`);
    }
  }
  const hasConfigFile = nonEmpty(env['LB_CONFIG']);
  const environmentId = nonEmpty(env['LB_ENVIRONMENT_ID']) ? 'set' : 'not set';
  const apiKey = nonEmpty(env['LB_API_KEY']) ? 'set' : 'not set';
  if (!hasConfigFile && env['LB_API'] === 'optimizer') {
    const tenantId = nonEmpty(env['LB_OPTIMIZER_TENANT_ID']) ? 'set' : 'not set';
    const viewId = nonEmpty(env['LB_OPTIMIZER_VIEW_ID']) ? 'set' : 'not set';
    if (tenantId === 'not set')
      problems.push('LB_OPTIMIZER_TENANT_ID is not set (the server will start in setup mode)');
    if (viewId === 'not set')
      problems.push('LB_OPTIMIZER_VIEW_ID is not set (the server will start in setup mode)');
    if (apiKey === 'set')
      problems.push('LB_API_KEY is set, but LB_API=optimizer takes no key (public catalog views only)');
    return {
      name,
      problems,
      pinned: pinnedVersion(args),
      environmentId,
      apiKey,
      optimizer: { tenantId, viewId },
    };
  }
  if (!hasConfigFile) {
    if (environmentId === 'not set')
      problems.push('LB_ENVIRONMENT_ID is not set (the server will start in setup mode)');
    if (apiKey === 'not set') problems.push('LB_API_KEY is not set (the server will start in setup mode)');
  }
  return { name, problems, pinned: pinnedVersion(args), environmentId, apiKey };
}

export interface LocalReport {
  readonly lines: string[];
  /** Number of things worth fixing; informational lines do not count. */
  readonly warnings: number;
}

/** Plugin directories Claude Code may have installed; the search is shallow and bounded. */
function findInstalledPlugins(fs: Fs, home: string): Array<{ dir: string; version: string }> {
  const found: Array<{ dir: string; version: string }> = [];
  const walk = (dir: string, depth: number): void => {
    if (depth > 5 || found.length >= 10) return;
    const manifest = fs.readText(join(dir, '.claude-plugin', 'plugin.json'));
    if (manifest !== undefined) {
      try {
        const doc = JSON.parse(manifest) as Record<string, unknown>;
        if (doc['name'] === PACKAGE && typeof doc['version'] === 'string') {
          found.push({ dir, version: doc['version'] });
        }
      } catch {
        // not a manifest we can read: skip it
      }
      return;
    }
    for (const name of fs.list(dir)) {
      if (name.startsWith('.') || name === 'node_modules') continue;
      walk(join(dir, name), depth + 1);
    }
  };
  walk(join(home, '.claude', 'plugins'), 0);
  return found;
}

/** Compare a plugin or pinned version with the running package version. */
export function versionNote(label: string, found: string, running: string): string | undefined {
  return found === running
    ? undefined
    : `${label} is ${found}, this package is ${running}: update whichever is older so they match`;
}

export function checkLocal(fs: Fs, env: Env, packageVersion: string): LocalReport {
  const lines: string[] = ['MCP client configuration (read-only; values are never shown):'];
  let warnings = 0;
  let entries = 0;
  const warn = (line: string): void => {
    warnings++;
    lines.push(`    warning: ${line}`);
  };
  for (const c of candidates(env)) {
    const text = fs.readText(c.path);
    if (text === undefined) continue;
    let doc: unknown;
    try {
      doc = JSON.parse(text);
    } catch {
      // VS Code and others allow comments; do not guess, just say it was not read.
      lines.push(`  ${c.client}: ${c.path}: not valid JSON, skipped`);
      continue;
    }
    const sets: Array<[string, unknown]> = isRecord(doc) ? [['', doc[c.key]]] : [];
    if (c.projectScoped && isRecord(doc) && isRecord(doc['projects'])) {
      const project = doc['projects'][env.cwd];
      if (isRecord(project)) sets.push([' (this project)', project[c.key]]);
    }
    const mine = sets.flatMap(([suffix, servers]) =>
      isRecord(servers)
        ? Object.entries(servers).flatMap(([name, entry]) =>
            isRecord(entry) && looksLikeOurs(name, entry) ? [{ name: name + suffix, entry }] : [],
          )
        : [],
    );
    if (mine.length === 0) {
      lines.push(`  ${c.client}: ${c.path}: no ${PACKAGE} entry`);
      continue;
    }
    for (const { name, entry } of mine) {
      entries++;
      const r = inspectEntry(name, entry);
      lines.push(
        `  ${c.client}: ${c.path}: entry "${name.slice(0, 40)}": ${r.optimizer === undefined ? `LB_ENVIRONMENT_ID ${r.environmentId}, LB_API_KEY ${r.apiKey}` : `optimizer: LB_OPTIMIZER_TENANT_ID ${r.optimizer.tenantId}, LB_OPTIMIZER_VIEW_ID ${r.optimizer.viewId}`}${r.pinned === undefined ? ', version not pinned' : `, pinned to ${r.pinned}`}`,
      );
      for (const p of r.problems) warn(p);
      if (r.pinned !== undefined) {
        const note = versionNote('the pinned version', r.pinned, packageVersion);
        if (note !== undefined) warn(note);
      }
    }
  }
  if (entries === 0) {
    lines.push(
      `  No ${PACKAGE} entry found in the client files doctor knows. If you configure it elsewhere, ignore this;`,
    );
    lines.push(`  \`${PACKAGE} config snippet <claude-code|claude-desktop|cursor|vscode>\` prints one.`);
  }
  if (entries > 1) {
    lines.push(
      '  Several entries found: assistants see several servers; each skill picks one by name and `whoami`.',
    );
  }
  const plugins = findInstalledPlugins(fs, env.home);
  if (plugins.length === 0) {
    lines.push(
      'Claude Code plugin: not found under ~/.claude/plugins (fine if you use the plain MCP server).',
    );
  }
  for (const p of plugins) {
    const note = versionNote('the Claude Code plugin', p.version, packageVersion);
    lines.push(`Claude Code plugin: version ${p.version} at ${p.dir}`);
    if (note !== undefined) warn(note);
  }
  return { lines, warnings };
}
