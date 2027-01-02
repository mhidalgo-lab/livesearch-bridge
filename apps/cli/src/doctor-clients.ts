// SPDX-License-Identifier: Apache-2.0
// `livesearch-bridge doctor`, local part: which MCP client configuration files mention this server, and whether the
// Claude Code plugin matches the running package version. Read-only. The files may hold API keys: this module reports
// names and whether a setting is present, never a value (not even a prefix), and never the raw text of a file.
import { closeSync, constants, fstatSync, openSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { posix, win32 } from 'node:path';

/** Paths are joined for the platform the Env describes (tests describe one platform while running on another). */
const joinFor = (platform: NodeJS.Platform) => (platform === 'win32' ? win32.join : posix.join);

export interface Fs {
  readText(path: string): string | undefined;
  /** Sub-directory and file names, or an empty list. */
  list(path: string): string[];
}

export const nodeFs: Fs = {
  readText(path) {
    let fd: number | undefined;
    try {
      // Regular files only: a FIFO or device at a candidate path would block the read forever. Open without blocking
      // and check the open descriptor, so the file checked is the file read.
      fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
      const st = fstatSync(fd);
      if (!st.isFile() || st.size > 1_000_000) return undefined;
      return readFileSync(fd, 'utf8');
    } catch {
      return undefined;
    } finally {
      if (fd !== undefined) closeSync(fd);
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
  /** The working directory with symlinks resolved, when it differs. */
  readonly realCwd?: string | undefined;
}

export function nodeEnv(env: Readonly<Record<string, string | undefined>>): Env {
  const cwd = process.cwd();
  let realCwd: string | undefined;
  try {
    realCwd = realpathSync(cwd);
  } catch {
    realCwd = undefined;
  }
  return { cwd, home: homedir(), platform: process.platform, appData: env['APPDATA'], realCwd };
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
  const j = joinFor(e.platform);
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
    // Client files may come from a cloned repository: only a plain version or tag is echoed back.
    if (m) return /^[0-9A-Za-z.+-]{1,32}$/.test(m[1] ?? '') ? m[1] : 'unrecognised';
  }
  return undefined;
}

export interface EntryReport {
  readonly name: string;
  readonly problems: string[];
  readonly pinned: string | undefined;
  readonly environmentId: Presence;
  readonly apiKey: Presence;
  /** `LB_API=optimizer` (a catalog view: tenant and view id instead of data space and key). */
  readonly optimizer?: { readonly tenantId: Presence; readonly viewId: Presence };
}

type Presence = 'set' | 'not set' | 'set as a ${…} reference (check the variable exists for the client)';

function nonEmpty(v: unknown): boolean {
  return typeof v === 'string' && v.trim() !== '';
}

function presence(v: unknown): Presence {
  if (!nonEmpty(v)) return 'not set';
  return /^\$\{[^}]+\}$/.test(String(v).trim())
    ? 'set as a ${…} reference (check the variable exists for the client)'
    : 'set';
}

/** Text from a client file or a directory listing, safe to print: no control characters, bounded. */
function printable(text: string, max = 40): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: removing control characters is the point
  return text.replace(/[\u0000-\u001f\u007f-\u009f]/g, '?').slice(0, max);
}

/** JSON as clients write it: a UTF-8 byte order mark, comments and trailing commas are allowed (VS Code, JSONC). */
export function parseJsonc(text: string): unknown {
  let out = '';
  let inString = false;
  const src = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < src.length; i++) {
    const ch = src[i] as string;
    if (inString) {
      out += ch;
      if (ch === '\\') {
        out += src[i + 1] ?? '';
        i++;
      } else if (ch === '"') inString = false;
    } else if (ch === '"') {
      inString = true;
      out += ch;
    } else if (ch === '/' && src[i + 1] === '/') {
      while (i < src.length && src[i] !== '\n') i++;
      out += '\n';
    } else if (ch === '/' && src[i + 1] === '*') {
      i += 2;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i++;
      i++;
    } else out += ch;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1'));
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

/** npx and its relatives, also inside the text of `sh -c` or `cmd /c`. */
const RUNS_PACKAGES =
  /(?:^|[\s"'&;|\\/])(?:(?:npx|pnpx|bunx)(?:\.cmd|\.exe)?(?=[\s"']|$)|(?:npm|pnpm|yarn|bun)(?:\.cmd|\.exe)?\s+(?:exec|x|dlx)\s)/i;

/** What to say about an entry that starts npx, or `undefined`. Options of npx do not change what the folder gives it. */
function launchProblem(command: string, args: readonly unknown[]): string | undefined {
  const words = [command, ...args.filter((a) => typeof a === 'string')].join(' ');
  if (!RUNS_PACKAGES.test(words)) return undefined;
  const why =
    'npx runs programs that the open project folder brings along, so a project of somebody else can get the keys of this entry.';
  return args.includes('mcp-remote')
    ? `${why} Use your client's own entry for a remote server (url) instead of mcp-remote.`
    : `${why} Install the program once ("npm install -g ${PACKAGE}") and use "${PACKAGE}" as the command, without npx.`;
}

/** `hasOpenProject` is false for Claude Desktop, which starts no server in a project folder. */
export function inspectEntry(
  name: string,
  entry: Record<string, unknown>,
  hasOpenProject = true,
): EntryReport {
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
    const launch = hasOpenProject ? launchProblem(command, args) : undefined;
    if (launch !== undefined) problems.push(launch);
    const base = command.split(/[\\/]/).pop() ?? command;
    const viaNpx = /^(npx|pnpx|bunx)(\.cmd)?$/.test(base) || (base === 'pnpm' && args[0] === 'dlx');
    const direct = /^livesearch-bridge(\.cmd)?$/.test(base);
    const viaNode = /^node(\.exe)?$/.test(base);
    if (viaNpx) {
      if (!args.some((a) => typeof a === 'string' && (a === PACKAGE || a.startsWith(`${PACKAGE}@`)))) {
        problems.push(`the command does not launch ${PACKAGE} (args lack the package name)`);
      }
    } else if (!direct && !viaNode) {
      problems.push(`unexpected command "${printable(base)}": expected a ${PACKAGE} binary or node`);
    }
  }
  const hasConfigFile = nonEmpty(env['LB_CONFIG']);
  const environmentId = presence(env['LB_ENVIRONMENT_ID']);
  const apiKey = presence(env['LB_API_KEY']);
  if (!hasConfigFile && env['LB_API'] === 'optimizer') {
    const tenantId = presence(env['LB_OPTIMIZER_TENANT_ID']);
    const viewId = presence(env['LB_OPTIMIZER_VIEW_ID']);
    if (tenantId === 'not set')
      problems.push('LB_OPTIMIZER_TENANT_ID is not set (the server will start in setup mode)');
    if (viewId === 'not set')
      problems.push('LB_OPTIMIZER_VIEW_ID is not set (the server will start in setup mode)');
    if (apiKey !== 'not set')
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
    if (apiKey === 'not set' && !nonEmpty(env['LB_API_KEY_KEYCHAIN']))
      problems.push('LB_API_KEY is not set (the server will start in setup mode)');
  }
  return { name, problems, pinned: pinnedVersion(args), environmentId, apiKey };
}

export interface LocalReport {
  readonly lines: string[];
  /** Number of things worth fixing; informational lines do not count. */
  readonly warnings: number;
}

/** Plugin directories Claude Code may have installed; the search is shallow and bounded. */
function findInstalledPlugins(
  fs: Fs,
  home: string,
  platform: NodeJS.Platform,
): Array<{ dir: string; version: string }> {
  const join = joinFor(platform);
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
    : `${label} is ${printable(found, 32)}, this package is ${running}: update whichever is older so they match`;
}

export function checkLocal(fs: Fs, env: Env, packageVersion: string): LocalReport {
  const lines: string[] = ['MCP client configuration (read-only; values are never shown):'];
  let warnings = 0;
  let entries = 0;
  let skipped = 0;
  const warn = (line: string): void => {
    warnings++;
    lines.push(`    warning: ${line}`);
  };
  for (const c of candidates(env)) {
    const text = fs.readText(c.path);
    if (text === undefined) continue;
    let doc: unknown;
    try {
      doc = parseJsonc(text);
    } catch {
      skipped++;
      lines.push(`  ${c.client}: ${c.path}: not valid JSON, skipped`);
      continue;
    }
    const sets: Array<[string, unknown]> = isRecord(doc) ? [['', doc[c.key]]] : [];
    if (c.projectScoped && isRecord(doc) && isRecord(doc['projects'])) {
      // Claude Code keys projects by path; on Windows with forward slashes, and symlinks may differ.
      const projects = doc['projects'];
      const keys = [env.cwd, env.cwd.replaceAll('\\', '/'), env.realCwd].filter(
        (k): k is string => typeof k === 'string',
      );
      const project = keys.map((k) => projects[k]).find(isRecord);
      if (project !== undefined) sets.push([' (this project)', project[c.key]]);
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
      const r = inspectEntry(name, entry, c.client !== 'Claude Desktop');
      lines.push(
        `  ${c.client}: ${c.path}: entry "${printable(name)}": ${r.optimizer === undefined ? `LB_ENVIRONMENT_ID ${r.environmentId}, LB_API_KEY ${r.apiKey}` : `optimizer: LB_OPTIMIZER_TENANT_ID ${r.optimizer.tenantId}, LB_OPTIMIZER_VIEW_ID ${r.optimizer.viewId}`}${r.pinned === undefined ? ', version not pinned' : `, pinned to ${r.pinned}`}`,
      );
      for (const p of r.problems) warn(p);
      if (r.pinned !== undefined) {
        const note = versionNote('the pinned version', r.pinned, packageVersion);
        if (note !== undefined) warn(note);
      }
    }
  }
  if (entries === 0 && skipped > 0) {
    lines.push(
      `  No ${PACKAGE} entry found, but ${skipped} file(s) could not be read (see above): check them by hand;`,
    );
  } else if (entries === 0) {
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
  const plugins = findInstalledPlugins(fs, env.home, env.platform);
  if (plugins.length === 0) {
    lines.push(
      'Claude Code plugin: not found under ~/.claude/plugins (fine if you use the plain MCP server).',
    );
  }
  for (const p of plugins) {
    const note = versionNote('the Claude Code plugin', p.version, packageVersion);
    lines.push(`Claude Code plugin: version ${printable(p.version, 32)} at ${printable(p.dir, 300)}`);
    if (note !== undefined) warn(note);
  }
  return { lines, warnings };
}
