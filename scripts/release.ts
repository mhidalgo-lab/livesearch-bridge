// SPDX-License-Identifier: Apache-2.0
// Release helpers (docs/dev/releasing.md).
//   sync-version [--check]  write (or check) the published version everywhere it is repeated
//   plan                    print, as GitHub step outputs, what the release workflow should do now:
//                           mode=version (pending changesets, or shipped dependencies changed since the release tag)
//                           | publish (version not yet on npm, in a GitHub Release and in the MCP Registry) | none;
//                           version=<x.y.z>
//   dependency-changeset    write .changeset/dependency-updates.md listing what ships differently from tag v<version>
//                           (the version job runs it before `changeset version`, which consumes the file)
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { agentPluginMcpJson, PLUGIN_PATH, pluginMcpJson } from '../apps/cli/src/plugin-mcp.ts';
import { dependencyChangeset, SHIPPED_FILES, shipped, shippedChanges } from './release-deps.ts';
import { decide } from './release-plan.ts';

const root = new URL('../', import.meta.url);
const read = (path: string): string => readFileSync(new URL(path, root), 'utf8');
const cliPackage = JSON.parse(read('apps/cli/package.json')) as {
  name: string;
  version: string;
  mcpName: string;
  repository: { url: string };
};
const version = cliPackage.version;

/** Every file that repeats the version, with the content it must have. */
function expectedFiles(): Map<string, string> {
  const files = new Map<string, string>();
  files.set(
    'packages/core/src/version.ts',
    read('packages/core/src/version.ts').replace(
      /export const VERSION = '[^']*';/,
      `export const VERSION = '${version}';`,
    ),
  );
  const json = (path: string, update: (doc: Record<string, unknown>) => void) => {
    const doc = JSON.parse(read(path)) as Record<string, unknown>;
    update(doc);
    files.set(path, `${JSON.stringify(doc, null, 2)}\n`);
  };
  json('server.json', (d) => {
    d['version'] = version;
    for (const p of (d['packages'] ?? []) as Array<Record<string, unknown>>) p['version'] = version;
  });
  json('plugin.json', (d) => {
    d['version'] = version;
  });
  json(`${PLUGIN_PATH}/.claude-plugin/plugin.json`, (d) => {
    d['version'] = version;
  });
  files.set(`${PLUGIN_PATH}/.mcp.json`, pluginMcpJson(version));
  files.set('mcp.json', agentPluginMcpJson(version));
  return files;
}

function syncVersion(check: boolean): number {
  const stale: string[] = [];
  for (const [path, content] of expectedFiles()) {
    let current = '';
    try {
      current = read(path);
    } catch {
      // missing counts as stale
    }
    if (current === content) continue;
    stale.push(path);
    if (!check) writeFileSync(new URL(path, root), content);
  }
  if (check && stale.length > 0) {
    console.error(
      `Version ${version} is not synced in: ${stale.join(', ')}. Run: node scripts/release.ts sync-version`,
    );
    return 1;
  }
  if (!check)
    console.log(stale.length ? `Synced ${version} into ${stale.join(', ')}` : `Already at ${version}`);
  return 0;
}

const REGISTRY = 'https://registry.modelcontextprotocol.io';

/** `undefined` when the answer could not be read (network, rate limit): decide() treats that as not done. */
async function exists(url: string, headers: Record<string, string> = {}): Promise<boolean | undefined> {
  try {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(15_000) });
    if (res.status === 404) return false;
    return res.ok ? true : undefined;
  } catch {
    return undefined;
  }
}

async function inRegistry(): Promise<boolean | undefined> {
  try {
    const url = `${REGISTRY}/v0/servers?search=${encodeURIComponent(cliPackage.mcpName)}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
    if (!res.ok) return undefined;
    const body = (await res.json()) as { servers?: Array<{ server?: { name?: string; version?: string } }> };
    return (body.servers ?? []).some(
      (s) => s.server?.name === cliPackage.mcpName && s.server?.version === version,
    );
  } catch {
    return undefined;
  }
}

function repository(): string {
  return (
    process.env['GITHUB_REPOSITORY'] ??
    cliPackage.repository.url.replace(/^git\+https:\/\/github\.com\/|\.git$/g, '')
  );
}

/** A file as it was at a tag, through the contents API; undefined when it does not exist there. Throws when unreadable. */
async function readAtTag(repo: string, tag: string, path: string): Promise<string | undefined> {
  const token = process.env['GH_TOKEN'];
  const res = await fetch(
    `https://api.github.com/repos/${repo}/contents/${path}?ref=${encodeURIComponent(tag)}`,
    {
      headers: {
        accept: 'application/vnd.github.raw+json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      signal: AbortSignal.timeout(15_000),
    },
  );
  if (res.status === 404) return undefined;
  if (!res.ok) throw new Error(`GitHub answered ${res.status} for ${path} at ${tag}`);
  return res.text();
}

/** What ships differently from tag `v<version>`: changelog lines, or undefined when the tag could not be read. */
async function changesSinceRelease(): Promise<string[] | undefined> {
  const tag = `v${version}`;
  const repo = repository();
  try {
    const old = new Map<string, string | undefined>();
    for (const path of SHIPPED_FILES) old.set(path, await readAtTag(repo, tag, path));
    // Without the CLI manifest the tag is not a release of this package (or does not exist): nothing to compare.
    if (old.get('apps/cli/package.json') === undefined) return undefined;
    const current = (path: string): string | undefined => {
      try {
        return read(path);
      } catch {
        return undefined;
      }
    };
    return shippedChanges(
      shipped((path) => old.get(path)),
      shipped(current),
    );
  } catch (error) {
    console.error(
      `Could not compare with ${tag}: ${error instanceof Error ? error.message : 'unknown error'}`,
    );
    return undefined;
  }
}

async function dependencyChangesetCommand(): Promise<number> {
  const lines = await changesSinceRelease();
  if (lines === undefined || lines.length === 0) {
    console.log(`No shipped dependency changes since v${version}.`);
    return 0;
  }
  const path = '.changeset/dependency-updates.md';
  writeFileSync(new URL(path, root), dependencyChangeset(cliPackage.name, lines));
  console.log(`Wrote ${path}:\n${lines.map((l) => `- ${l}`).join('\n')}`);
  return 0;
}

async function plan(): Promise<number> {
  const pending = execFileSync('git', ['ls-files', '.changeset/*.md'], { cwd: root, encoding: 'utf8' })
    .split('\n')
    .filter((f) => f !== '' && !f.endsWith('README.md')).length;
  const repo = repository();
  const token = process.env['GH_TOKEN'];
  const quiet = pending > 0 || version === '0.0.0';
  const state = {
    pendingChangesets: pending,
    version,
    onNpm: quiet ? undefined : await exists(`https://registry.npmjs.org/${cliPackage.name}/${version}`),
    githubRelease: quiet
      ? undefined
      : await exists(`https://api.github.com/repos/${repo}/releases/tags/v${version}`, {
          accept: 'application/vnd.github+json',
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        }),
    inRegistry: quiet ? undefined : await inRegistry(),
  };
  // Only a fully released version is compared with its tag: otherwise the mode is already version or publish.
  let changes: string[] | undefined;
  if (decide(state) === 'none' && !quiet) {
    changes = await changesSinceRelease();
    if (changes !== undefined && changes.length > 0) {
      // A workflow command on stderr, so the step's outputs (stdout, tee'd into GITHUB_OUTPUT) stay key=value only.
      console.error(
        `::notice title=Shipped dependencies changed since v${version}::${changes.join('; ').replace(/[\r\n%]/g, ' ')}`,
      );
    }
  }
  const mode = decide({ ...state, shippedChanges: changes?.length });
  console.log(`mode=${mode}\nversion=${version}`);
  return 0;
}

const [command, flag] = process.argv.slice(2);
if (command === 'sync-version') process.exitCode = syncVersion(flag === '--check');
else if (command === 'plan') process.exitCode = await plan();
else if (command === 'dependency-changeset') process.exitCode = await dependencyChangesetCommand();
else {
  console.error('Usage: node scripts/release.ts sync-version [--check] | plan | dependency-changeset');
  process.exitCode = 2;
}
