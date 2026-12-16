// SPDX-License-Identifier: Apache-2.0
// OWASP ZAP baseline (passive) scans of the panel. `pnpm e2e:zap` (needs Docker, and `pnpm build` first) starts the same
// throwaway server as the browser E2E (temporary SQLite, fake identity provider on loopback, random secrets) and runs ZAP
// from a pinned container image against that server only:
//   1. /              not signed in
//   2. /auth/login    not signed in (the page a stranger sees first)
//   3. /admin         not signed in (the redirect to sign-in)
//   4. /admin         signed in as the owner (a session cookie made by the real redirect flow, sent on every request),
//                     spidered through the links of the panel
// The ZAP spider is told never to follow `/auth/logout` (it would end the session it is scanning with) and not to post forms.
// A run fails on any unreviewed alert of risk Medium or High. Accepted alerts live in `.zap/rules.tsv` with a reason.
// Reports go to `zap-reports/` (gitignored); a report that contains a secret of this run is deleted and fails the run.
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer, type TestServer } from './server.ts';

/** Pinned by digest (the `stable` tag moves). Update with `docker pull ghcr.io/zaproxy/zaproxy:stable`, then copy the digest. */
export const ZAP_IMAGE =
  'ghcr.io/zaproxy/zaproxy@sha256:781a2bdaea47324e7bab583e2263f21d257b0aee61ed51521a5be45f5f5081ef';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const OUT = join(ROOT, 'zap-reports');
const RULES = join(ROOT, '.zap', 'rules.tsv');

interface Alert {
  readonly pluginid: string;
  readonly alert: string;
  readonly riskcode: string;
  readonly instances?: readonly { readonly uri: string; readonly method: string }[];
}
interface Report {
  readonly site?: readonly { readonly alerts?: readonly Alert[] }[];
}

/** A tiny cookie jar and redirect follower: what a browser does, without one. */
class Jar {
  readonly #cookies = new Map<string, string>();
  keep(res: Response): void {
    for (const line of res.headers.getSetCookie()) {
      const [pair = ''] = line.split(';');
      const eq = pair.indexOf('=');
      if (/max-age=0|expires=thu, 01 jan 1970/i.test(line)) this.#cookies.delete(pair.slice(0, eq));
      else this.#cookies.set(pair.slice(0, eq), pair.slice(eq + 1));
    }
  }
  header(): Record<string, string> {
    return this.#cookies.size === 0
      ? {}
      : { cookie: [...this.#cookies].map(([k, v]) => `${k}=${v}`).join('; ') };
  }
  get(name: string): string | undefined {
    return this.#cookies.get(name);
  }
}

/** Binds the owner with a setup code and returns the session cookie as `name=value`. */
async function signIn(server: TestServer): Promise<string> {
  const jar = new Jar();
  const origin = new URL(server.base).origin;
  const page = await fetch(`${server.base}/auth/setup`);
  jar.keep(page);
  const html = await page.text();
  const token = /name="_csrf" value="([^"]+)"/.exec(html)?.[1];
  // The first provider radio: its value is the provider id.
  const radio = /<input[^>]*type="radio"[^>]*>/.exec(html)?.[0] ?? '';
  const providerId = /value="([^"]+)"/.exec(radio)?.[1];
  if (token === undefined || providerId === undefined)
    throw new Error('the setup page has no form token or provider');
  const start = await fetch(`${server.base}/auth/setup`, {
    method: 'POST',
    redirect: 'manual',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      origin,
      'sec-fetch-site': 'same-origin',
      ...jar.header(),
    },
    body: new URLSearchParams({ _csrf: token, code: server.setupCode(), provider: providerId }).toString(),
  });
  jar.keep(start);
  let next = start.headers.get('location');
  for (let i = 0; next !== null && i < 10; i++) {
    const res = await fetch(new URL(next, server.base).href, { redirect: 'manual', headers: jar.header() });
    jar.keep(res);
    next = res.headers.get('location');
  }
  const session = jar.get('lb_session');
  if (session === undefined) throw new Error('sign-in through the setup code produced no session cookie');
  return `lb_session=${session}`;
}

/** A replacer rule that adds one request header to everything ZAP sends. */
function header(i: number, name: string, value: string): string {
  const p = `replacer.full_list(${i})`;
  return [
    `-config ${p}.description=${name}`,
    `-config ${p}.enabled=true`,
    `-config ${p}.matchtype=REQ_HEADER`,
    `-config ${p}.matchstr=${name}`,
    `-config ${p}.regex=false`,
    `-config ${p}.replacement=${value}`,
  ].join(' ');
}

/** Keeps the spider away from signing out, whatever else it does. */
const NO_LOGOUT = [
  '-config globalexcludeurl.url_list.url(0).regex=.*/auth/logout.*',
  '-config globalexcludeurl.url_list.url(0).enabled=true',
  '-config spider.postform=false',
].join(' ');

/** Docker Desktop (Windows/macOS/WSL) runs containers in a VM whose `localhost` is not this machine's. */
function dockerIsDesktop(): boolean {
  const info = spawnSync('docker', ['info', '--format', '{{.OperatingSystem}}'], { encoding: 'utf8' });
  return /docker desktop/i.test(info.stdout);
}

const RELAY = 'lb-zap-relay';
const RELAY_PY = `
import asyncio, sys
port = int(sys.argv[1])
async def pipe(r, w):
    try:
        while (d := await r.read(65536)):
            w.write(d); await w.drain()
    except Exception:
        pass
    finally:
        w.close()
async def handle(r, w):
    try:
        ur, uw = await asyncio.open_connection('host.docker.internal', port)
    except Exception:
        w.close(); return
    await asyncio.gather(pipe(r, uw), pipe(ur, w))
async def main():
    srv = await asyncio.start_server(handle, '127.0.0.1', port)
    async with srv:
        await srv.serve_forever()
asyncio.run(main())
`;

/** Makes the VM's `localhost:<port>` reach the server on this machine's loopback (Docker Desktop only). */
function startRelay(port: number): void {
  const run = spawnSync(
    'docker',
    [
      'run',
      '-d',
      '--rm',
      '--name',
      RELAY,
      '--network',
      'host',
      '--entrypoint',
      'python3',
      ZAP_IMAGE,
      '-c',
      RELAY_PY,
      String(port),
    ],
    { stdio: ['ignore', 'ignore', 'inherit'] },
  );
  if (run.status !== 0) throw new Error('could not start the loopback relay container');
}

function stopRelay(): void {
  spawnSync('docker', ['rm', '-f', RELAY], { stdio: 'ignore' });
}

function zap(args: readonly string[]): number {
  const run = spawnSync(
    'docker',
    ['run', '--rm', '--network', 'host', '-v', `${OUT}:/zap/wrk:rw`, ZAP_IMAGE, ...args],
    { stdio: 'inherit' },
  );
  if (run.error !== undefined) throw run.error;
  return run.status ?? 3;
}

const IGNORED = new Set(
  readFileSync(RULES, 'utf8')
    .split('\n')
    .filter((l) => l.trim() !== '' && !l.startsWith('#'))
    .map((l) => l.split('\t'))
    .filter((f) => f[1] === 'IGNORE')
    .map((f) => f[0]),
);

async function main(): Promise<number> {
  rmSync(OUT, { recursive: true, force: true });
  mkdirSync(OUT, { recursive: true });
  chmodSync(OUT, 0o777); // the container's `zap` user writes the reports
  const server = await startServer({ tokenSignIn: true });
  const desktop = dockerIsDesktop();
  if (desktop) startRelay(Number(new URL(server.base).port));
  const secrets: string[] = [server.adminToken];
  let failed = false;
  try {
    // startServer made the owner with `admin init`; bind it to the provider account and keep the session.
    const cookie = await signIn(server);
    secrets.push(cookie.slice(cookie.indexOf('=') + 1));
    writeFileSync(join(OUT, 'rules.tsv'), readFileSync(RULES));

    const common = ['-I', '-c', '/zap/wrk/rules.tsv', '-m', '1'];
    const runs = [
      { name: 'root', path: '/', cookie: false },
      { name: 'login', path: '/auth/login', cookie: false },
      { name: 'admin-anonymous', path: '/admin', cookie: false },
      { name: 'admin', path: '/admin', cookie: true },
    ];
    for (const run of runs) {
      console.error(`\n=== ZAP ${run.name} ===`);
      const args = [
        'zap-baseline.py',
        '-t',
        `${server.base}${run.path}`,
        ...common,
        '-z',
        // The exclusion and, for the signed-in run, the cookie.
        run.cookie ? `${NO_LOGOUT} ${header(0, 'Cookie', cookie)}` : NO_LOGOUT,
        '-J',
        `${run.name}.json`,
        '-r',
        `${run.name}.html`,
      ];
      // One retry: ZAP's start-up (add-on updates, the first connection) occasionally fails before it scans anything.
      let status = zap(args);
      if (status > 2) status = zap(args);
      const jsonPath = join(OUT, `${run.name}.json`);
      if (status > 2 || !existsSync(jsonPath)) {
        console.error(
          `ZAP ${run.name} did not complete (exit ${status}); the server's last log lines:\n${server.logs().split('\n').slice(-8).join('\n')}`,
        );
        failed = true;
        continue;
      }
      const text = readFileSync(jsonPath, 'utf8') + readFileSync(join(OUT, `${run.name}.html`), 'utf8');
      if (secrets.some((s) => text.includes(s))) {
        // Delete both reports so neither a local run nor the workflow's artifact upload keeps the secret.
        rmSync(jsonPath, { force: true });
        rmSync(join(OUT, `${run.name}.html`), { force: true });
        console.error(`ZAP ${run.name}: report contains a secret value; deleted it`);
        failed = true;
        continue;
      }
      const report = JSON.parse(readFileSync(jsonPath, 'utf8')) as Report;
      for (const a of report.site?.flatMap((s) => s.alerts ?? []) ?? []) {
        const risk = Number(a.riskcode);
        const n = a.instances?.length ?? 0;
        const reviewed = IGNORED.has(a.pluginid);
        console.error(
          `${risk >= 2 && !reviewed ? 'FAIL' : 'note'}  [${a.pluginid}] ${a.alert} (risk ${risk}, ${n} instance(s))${reviewed ? ' reviewed' : ''}`,
        );
        if (risk >= 2 && !reviewed) failed = true;
      }
    }
    if (/lb[st]_[A-Za-z0-9_-]{20,}/.test(server.logs())) {
      console.error('the server log holds a credential');
      failed = true;
    }
  } finally {
    if (desktop) stopRelay();
    await server.stop();
  }
  console.error(failed ? '\nZAP scan FAILED' : '\nZAP scan passed (no unreviewed Medium or High alert)');
  return failed ? 1 : 0;
}

process.exitCode = await main();
