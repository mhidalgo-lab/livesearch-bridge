// SPDX-License-Identifier: Apache-2.0
// pnpm smoke:docker — the container image as an operator would run it: `version`, then `serve` with a read-only root
// filesystem until the image's own HEALTHCHECK passes, `/readyz`, no master key in the log, and a clean stop.
//   pnpm smoke:docker                 builds docker/Dockerfile as livesearch-bridge:smoke first
//   pnpm smoke:docker --image TAG     tests an image that already exists (what CI and a release do)
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { get } from 'node:http';
import { join } from 'node:path';
import { ROOT } from './files.ts';

const name = `lb-smoke-${process.pid}`;
const key = randomBytes(32).toString('base64');
const docker = (...args: string[]): string =>
  execFileSync('docker', args, { encoding: 'utf8', env: { ...process.env, LB_MASTER_KEY: key } }).trim();
/** stdout and stderr together: the server logs to stderr. */
const logs = (): string => {
  const r = spawnSync('docker', ['logs', name], { encoding: 'utf8' });
  return `${r.stdout}${r.stderr}`;
};
/** The status of `GET /readyz` with the given Host: the server only accepts its own address (fetch cannot set Host). */
const readyz = (port: number, host: string): Promise<number | undefined> =>
  new Promise((resolve, reject) => {
    const options = { host: '127.0.0.1', port, path: '/readyz', headers: { host }, timeout: 10_000 };
    get(options, (res) => {
      res.resume();
      resolve(res.statusCode);
    })
      .on('timeout', function () {
        this.destroy(new Error('/readyz timed out'));
      })
      .on('error', reject);
  });
const check = (ok: boolean, what: string): void => {
  if (!ok) throw new Error(what);
  console.log(`ok: ${what}`);
};

const at = process.argv.indexOf('--image');
const image = at === -1 ? 'livesearch-bridge:smoke' : process.argv[at + 1];
if (!image) throw new Error('Usage: pnpm smoke:docker [--image TAG]');
if (at === -1)
  execFileSync('docker', ['build', '-f', 'docker/Dockerfile', '-t', image, '.'], {
    cwd: ROOT,
    stdio: 'inherit',
  });

const cli = JSON.parse(readFileSync(join(ROOT, 'apps/cli/package.json'), 'utf8')) as { version: string };
const version = docker('run', '--rm', '--read-only', image, 'version');
check(version.includes(cli.version), `the image prints version ${cli.version}`);
try {
  // /data is a tmpfs owned by the image's user (uid 65532). The key goes through this process's environment, never
  // argv. The faster interval only speeds up the wait: the check itself is the image's own HEALTHCHECK command.
  const run = `run -d --name ${name} --read-only --tmpfs /data:rw,uid=65532,gid=65532,mode=0700 -e LB_MASTER_KEY`;
  const health = '--health-interval 2s --health-start-period 1s --health-retries 5 -p 127.0.0.1::8787';
  docker(...run.split(' '), ...health.split(' '), image);
  const state = (format: string): string => docker('inspect', '--format', `{{.State.${format}}}`, name);
  for (let i = 0; i < 60 && state('Health.Status') !== 'healthy' && state('Running') === 'true'; i++)
    await new Promise((r) => setTimeout(r, 1000));
  check(state('Health.Status') === 'healthy', 'the server becomes healthy with a read-only root');
  const port = Number(docker('port', name, '8787/tcp').split('\n')[0]?.split(':').at(-1));
  check((await readyz(port, '127.0.0.1:8787')) === 200, '/readyz answers');
  check((await readyz(port, 'evil.example')) === 403, 'a foreign Host is refused');
  check(!logs().includes(key), 'the master key is not in the log');
  docker('stop', name);
  check(state('ExitCode') === '0', 'the server stops cleanly');
} catch (error) {
  console.error(logs().replaceAll(key, '[master key]'));
  throw error;
} finally {
  spawnSync('docker', ['rm', '-f', '-v', name]);
}
