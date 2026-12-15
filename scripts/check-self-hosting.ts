// SPDX-License-Identifier: Apache-2.0
// pnpm check:self-hosting — runs the commands of docs/guide/self-hosting.md that are marked ```sh ci, in order, in a
// scratch directory, against the built CLI (apps/cli/dist; run `pnpm build` first). The blocks share one shell, so a
// block can use what an earlier one made: a master key, a database, a server in the background, a backup. The guide
// therefore cannot drift from what the CLI does. YAML blocks are parsed too. Needs bash, curl and openssl (Linux and
// macOS; CI runs it on Linux).
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';

const GUIDE = fileURLToPath(new URL('../docs/guide/self-hosting.md', import.meta.url));
const BIN = fileURLToPath(new URL('../apps/cli/dist/index.mjs', import.meta.url));

export interface Block {
  /** 1-based line of the opening fence in the guide. */
  readonly line: number;
  readonly lang: string;
  /** Words after the language on the fence line (`ci`). */
  readonly flags: readonly string[];
  readonly code: string;
}

/** The fenced code blocks of a markdown text, with their info string split into language and flags. */
export function fencedBlocks(markdown: string): Block[] {
  const blocks: Block[] = [];
  const lines = markdown.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const open = /^```(\S*)\s*(.*?)\s*$/.exec(lines[i] ?? '');
    if (open === null) continue;
    const body: string[] = [];
    let j = i + 1;
    while (j < lines.length && !/^```\s*$/.test(lines[j] ?? '')) body.push(lines[j++] ?? '');
    blocks.push({
      line: i + 1,
      lang: open[1] ?? '',
      flags: (open[2] ?? '').split(/\s+/).filter((f) => f !== ''),
      code: body.join('\n'),
    });
    i = j;
  }
  return blocks;
}

export const ciBlocks = (markdown: string): Block[] =>
  fencedBlocks(markdown).filter((b) => b.lang === 'sh' && b.flags.includes('ci'));

/** What the checked blocks must exercise, so deleting a step from the guide cannot go unnoticed. */
export const REQUIRED = [
  'openssl rand -base64 32',
  'admin init',
  'credentials create',
  '--key-stdin',
  'serve',
  '/healthz',
  '/readyz',
  'VACUUM INTO',
  'rotate-keys',
];

export function missingSteps(blocks: readonly Block[]): string[] {
  const all = blocks.map((b) => b.code).join('\n');
  return REQUIRED.filter((needle) => !all.includes(needle));
}

/** The script that runs the blocks: one shell, stop at the first failure, say which block failed, clean up servers. */
export function buildScript(blocks: readonly Block[]): string {
  const parts = [
    'set -euo pipefail',
    '__BLOCK=0',
    `trap 'status=$?; [ "$status" -eq 0 ] || echo "check-self-hosting: failed in the block at line $__BLOCK of docs/guide/self-hosting.md" >&2; kill $(jobs -p) 2>/dev/null || true' EXIT`,
  ];
  for (const b of blocks) parts.push(`__BLOCK=${b.line}`, 'echo "--- self-hosting.md:$__BLOCK"', b.code);
  return `${parts.join('\n')}\n`;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

function main(): Promise<number> | number {
  const markdown = readFileSync(GUIDE, 'utf8');
  const problems: string[] = [];

  for (const block of fencedBlocks(markdown)) {
    if (block.lang === 'yaml' || block.lang === 'yml') {
      try {
        parseYaml(block.code);
      } catch (error) {
        problems.push(`YAML block at line ${block.line} does not parse: ${(error as Error).message}`);
      }
    }
  }
  const blocks = ciBlocks(markdown);
  if (blocks.length === 0) problems.push('the guide has no ```sh ci blocks');
  for (const step of missingSteps(blocks)) problems.push(`the checked blocks no longer cover "${step}"`);
  if (problems.length > 0) {
    for (const p of problems) console.error(`check-self-hosting: ${p}`);
    return 1;
  }
  if (process.platform === 'win32') {
    console.log('check-self-hosting: skipped on Windows (needs bash).');
    return 0;
  }
  if (!existsSync(BIN)) {
    console.error('check-self-hosting: apps/cli/dist/index.mjs is missing. Run pnpm build first.');
    return 1;
  }

  return (async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lb-selfhost-'));
    try {
      const bin = join(dir, 'bin');
      mkdirSync(bin);
      // The guide says `livesearch-bridge`; this is the one just built.
      const shim = join(bin, 'livesearch-bridge');
      writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${BIN}" "$@"\n`);
      chmodSync(shim, 0o755);
      const state = join(dir, 'state');
      const script = join(dir, 'guide.sh');
      writeFileSync(script, buildScript(blocks));
      const port = await freePort();
      const run = spawnSync('bash', [script], {
        cwd: dir,
        stdio: 'inherit',
        timeout: 180_000,
        // A clean environment: nothing of the developer's LB_* settings leaks in.
        env: {
          PATH: `${bin}:${process.env['PATH'] ?? ''}`,
          HOME: dir,
          LANG: 'C',
          STATE_DIR: state,
          LB_SERVE_PORT: String(port),
        },
      });
      if (run.status !== 0) {
        console.error(
          `check-self-hosting: the guide's commands failed (${run.error?.message ?? `exit ${run.status}`}).`,
        );
        return 1;
      }
      // The master keys must never reach the server's log.
      const log = existsSync(join(state, 'serve.log')) ? readFileSync(join(state, 'serve.log'), 'utf8') : '';
      const keys = readdirSync(state)
        .filter((f) => f.startsWith('master.key'))
        .flatMap((f) => readFileSync(join(state, f), 'utf8').split('\n'))
        .filter((k) => k.trim() !== '');
      if (keys.length === 0 || !log.includes('"serving"')) {
        console.error(
          'check-self-hosting: the server did not start as the guide says (no "serving" line in its log).',
        );
        return 1;
      }
      if (keys.some((k) => log.includes(k.trim()))) {
        console.error('check-self-hosting: a master key appears in the server log.');
        return 1;
      }
      console.log(
        `check-self-hosting: ${blocks.length} blocks of the guide ran and the server log is clean.`,
      );
      return 0;
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  })();
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  Promise.resolve(main()).then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      console.error(error);
      process.exitCode = 1;
    },
  );
}
