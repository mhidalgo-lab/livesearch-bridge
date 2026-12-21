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

/** Values from package.json, each held to a strict pattern before use. */
function checked(value: unknown, pattern: RegExp, what: string): string {
  if (typeof value !== 'string' || !pattern.test(value))
    throw new Error(`apps/cli/package.json: ${what} is not valid.`);
  return value;
}
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const MCP_NAME_RE = /^[a-z0-9.-]+\/[a-z0-9._-]+$/i;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const version = checked(cliPackage.version, SEMVER_RE, 'version');

/**
 * What the release checks ask about. The URLs they fetch are built from these constants only, never from package.json
 * (CodeQL js/file-access-to-http): the manifest's values are compared with them here and with the answers below.
 */
const NPM_NAME = 'livesearch-bridge';
const MCP_NAME = 'io.github.mhidalgo-lab/livesearch-bridge';
const DEFAULT_REPOSITORY = 'mhidalgo-lab/livesearch-bridge';
if (cliPackage.name !== NPM_NAME || checked(cliPackage.mcpName, MCP_NAME_RE, 'mcpName') !== MCP_NAME)
  throw new Error(
    `apps/cli/package.json: name and mcpName must be ${NPM_NAME} and ${MCP_NAME} (scripts/release.ts).`,
  );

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

/** A JSON answer, or `undefined` when it could not be read (network, rate limit); 404 is `null`. */
async function getJson(
  url: string,
  headers: Record<string, string> = {},
): Promise<unknown | null | undefined> {
  try {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(15_000) });
    if (res.status === 404) return null;
    return res.ok ? ((await res.json()) as unknown) : undefined;
  } catch {
    return undefined;
  }
}

/** Is this version on npm? Reads the package's metadata (a fixed URL) and looks for the version in it. */
async function onNpm(): Promise<boolean | undefined> {
  const body = await getJson(`https://registry.npmjs.org/${NPM_NAME}`, {
    accept: 'application/vnd.npm.install-v1+json',
  });
  if (body === null) return false;
  if (body === undefined) return undefined;
  const versions = (body as { versions?: Record<string, unknown> }).versions;
  return versions !== undefined && Object.hasOwn(versions, version);
}

/** Is there a GitHub Release for this version? Reads the latest releases of the repository and looks for its tag. */
async function githubRelease(repo: string): Promise<boolean | undefined> {
  const token = process.env['GH_TOKEN'];
  const body = await getJson(`https://api.github.com/repos/${repo}/releases?per_page=100`, {
    accept: 'application/vnd.github+json',
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  });
  if (body === null) return false;
  if (!Array.isArray(body)) return undefined;
  return body.some((r) => (r as { tag_name?: unknown }).tag_name === `v${version}`);
}

async function inRegistry(): Promise<boolean | undefined> {
  const body = await getJson(`${REGISTRY}/v0/servers?search=${encodeURIComponent(MCP_NAME)}`);
  if (body === null || body === undefined) return undefined;
  const servers =
    (body as { servers?: Array<{ server?: { name?: string; version?: string } }> }).servers ?? [];
  return servers.some((s) => s.server?.name === MCP_NAME && s.server?.version === version);
}

/** owner/name: the workflow's own repository, or this project's. */
function repository(): string {
  return checked(
    process.env['GITHUB_REPOSITORY'] ?? DEFAULT_REPOSITORY,
    REPO_RE,
    'the repository (owner/name)',
  );
}

/**
 * A file as it was at a release tag, read from the local git history (`git show`), never over the network: the
 * release jobs check out the full history with its tags. Undefined when the file does not exist at the tag; throws
 * when the tag is not there (the caller then skips the comparison).
 */
function readAtTag(tag: string, path: string): string | undefined {
  // Only the fixed list of shipped files, at a release tag of a checked version.
  if (!(SHIPPED_FILES as readonly string[]).includes(path) || !/^v[0-9A-Za-z.-]+$/.test(tag))
    throw new Error('readAtTag: refused a path or tag outside the release check.');
  const git = (args: string[]): string =>
    execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  try {
    git(['rev-parse', '--verify', '--quiet', `refs/tags/${tag}^{commit}`]);
  } catch {
    throw new Error(`tag ${tag} is not in the local history (fetch it, or check out with full history)`);
  }
  try {
    return git(['show', `refs/tags/${tag}:${path}`]);
  } catch {
    return undefined;
  }
}

/** What ships differently from tag `v<version>`: changelog lines, or undefined when the tag could not be read. */
async function changesSinceRelease(): Promise<string[] | undefined> {
  const tag = `v${version}`;
  try {
    const old = new Map<string, string | undefined>();
    for (const path of SHIPPED_FILES) old.set(path, readAtTag(tag, path));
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

/** What a dependency change line may contain: package names, versions, image refs and digests, and our own words. */
const SAFE_LINE_RE = /^[\w@/.:+~^ `()\u2192,-]{1,300}$/;
const PACKAGE_NAME_RE = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;

async function dependencyChangesetCommand(): Promise<number> {
  const lines = await changesSinceRelease();
  if (lines === undefined || lines.length === 0) {
    console.log(`No shipped dependency changes since v${version}.`);
    return 0;
  }
  const path = '.changeset/dependency-updates.md';
  // The lines describe files read from a release tag: keep only plain changelog characters before writing them, so
  // nothing in an old manifest can add front matter or markup to the changeset.
  const safe = lines.filter((l) => SAFE_LINE_RE.test(l));
  if (safe.length !== lines.length)
    console.error(`Dropped ${lines.length - safe.length} unexpected line(s).`);
  if (safe.length === 0) return 0;
  writeFileSync(
    new URL(path, root),
    dependencyChangeset(checked(cliPackage.name, PACKAGE_NAME_RE, 'name'), safe),
  );
  console.log(`Wrote ${path}:\n${lines.map((l) => `- ${l}`).join('\n')}`);
  return 0;
}

async function plan(): Promise<number> {
  const pending = execFileSync('git', ['ls-files', '.changeset/*.md'], { cwd: root, encoding: 'utf8' })
    .split('\n')
    .filter((f) => f !== '' && !f.endsWith('README.md')).length;
  const repo = repository();
  const quiet = pending > 0 || version === '0.0.0';
  const state = {
    pendingChangesets: pending,
    version,
    onNpm: quiet ? undefined : await onNpm(),
    githubRelease: quiet ? undefined : await githubRelease(repo),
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
