// SPDX-License-Identifier: Apache-2.0
// The system under test: the built `livesearch-bridge serve` (apps/cli/dist, run `pnpm build` first) on a temporary
// SQLite database and a random master key, a browser-facing fake OpenID Connect provider (e2e/idp.ts), all on loopback.
// The first owner is made with the real `admin init` command and setup codes with `admin setup-code`, against the same
// database. Nothing real, no network. The upstream (Live Search) is the synthetic outdoor store of the core test harness,
// answered on loopback by the same server as the identity provider (`server.idp.upstream`).
import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer as createHttpServer, type Server } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { type BrowserIdp, type IdpUser, startIdp } from './idp.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
export const CLI = join(ROOT, 'apps', 'cli', 'dist', 'index.mjs');
/** Sends the admin checks' upstream requests to the fake Live Search (see the file). */

/** Synthetic people of the outdoor store (the same one the unit tests use). */
export const OWNER: IdpUser = { sub: 'owner-sub', email: 'olive.owner@example.com', name: 'Olive Hartwell' };
export const STRANGER: IdpUser = {
  sub: 'stranger-sub',
  email: 'sam.stranger@example.com',
  name: 'Sam Rivers',
};
export const PROVIDER_LABEL = 'Trailhead SSO';

export interface TestServer {
  /** The address the browser uses (`http://localhost:<port>`). */
  readonly base: string;
  readonly idp: BrowserIdp;
  readonly dbPath: string;
  /** The admin token `admin init` printed (the token sign-in tests type it). */
  readonly adminToken: string;
  /** A fresh one-use setup code from `livesearch-bridge admin setup-code`. */
  setupCode(): string;
  /**
   * Makes every live panel session look as if its last sign-in was `minutes` ago (default 20: past the 10 minutes after
   * which sensitive actions ask to sign in again). Changes the database file directly.
   */
  ageSessions(minutes?: number): void;
  /** Makes every proposed change `minutes` older, so a waiting one expires (they last 30 minutes). */
  ageChanges(minutes?: number): void;
  /** Everything the server wrote to stderr so far (structured logs: must never hold a secret). */
  logs(): string;
  stop(): Promise<void>;
}

export interface StartOptions {
  /** `LB_PANEL_TOKEN_SIGNIN=on`. */
  readonly tokenSignIn?: boolean;
  /** More `LB_*` variables for the server. */
  readonly env?: Readonly<Record<string, string>>;
}

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createNetServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
  });
}

function waitFor(child: ChildProcess, needle: string, what: string): Promise<void> {
  let text = '';
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${what} did not start; stderr:\n${text}`)), 30_000);
    child.stderr?.on('data', (c: Buffer) => {
      text += c.toString();
      if (text.includes(needle)) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.once('exit', () => {
      clearTimeout(timer);
      reject(new Error(`${what} exited; stderr:\n${text}`));
    });
  });
}

export async function startServer(options: StartOptions = {}): Promise<TestServer> {
  if (!existsSync(CLI)) {
    throw new Error(`${CLI} is missing: run \`pnpm build\` before the browser tests.`);
  }
  const idp = await startIdp({ ...OWNER });
  const dir = mkdtempSync(join(tmpdir(), 'lb-e2e-'));
  const dbPath = join(dir, 'livesearch-bridge.db');
  const masterKey = randomBytes(32).toString('base64');
  const port = await freePort();
  const base = `http://localhost:${port}`;
  const baseEnv = { PATH: process.env['PATH'] ?? '', LB_DB_PATH: dbPath, LB_MASTER_KEY: masterKey };

  const init = execFileSync(
    process.execPath,
    [
      CLI,
      'admin',
      'init',
      '--name',
      OWNER.name ?? 'Owner',
      '--email',
      OWNER.email,
      '--workspace',
      'trailhead',
    ],
    { env: baseEnv, encoding: 'utf8' },
  );
  const adminToken = /ADMIN token[^\n]*\n(lbt_\S+)/.exec(init)?.[1];
  if (adminToken === undefined) throw new Error('admin init printed no admin token');

  const child = spawn(process.execPath, [CLI, 'serve'], {
    env: {
      ...baseEnv,
      LB_SERVE_HOST: '127.0.0.1',
      LB_SERVE_PORT: String(port),
      LB_PUBLIC_URL: base,
      LB_OIDC_ISSUER: idp.issuer,
      LB_OIDC_CLIENT_ID: idp.clientId,
      LB_OIDC_CLIENT_SECRET: idp.clientSecret,
      LB_OIDC_LABEL: PROVIDER_LABEL,
      LB_LOGIN_AUTO_PROVISION: 'off',
      // The one switch that allows a plain-http loopback identity provider. It also points every upstream request at
      // the fake Live Search that the same loopback server answers on /graphql (`server.idp.upstream`).
      LB_TEST_ENDPOINT: `${idp.issuer}/graphql`,
      ...(options.tokenSignIn === true ? { LB_PANEL_TOKEN_SIGNIN: 'on' } : {}),
      ...options.env,
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (c: Buffer) => {
    stderr += c.toString();
  });
  await waitFor(child, '"serving"', 'livesearch-bridge serve').catch(async (error: unknown) => {
    await idp.close();
    rmSync(dir, { recursive: true, force: true });
    throw error;
  });

  return {
    base,
    idp,
    dbPath,
    adminToken,
    setupCode() {
      const out = execFileSync(process.execPath, [CLI, 'admin', 'setup-code', '--json'], {
        env: baseEnv,
        encoding: 'utf8',
      });
      return (JSON.parse(out) as { code: string }).code;
    },
    ageSessions(minutes = 20) {
      const db = new DatabaseSync(dbPath);
      try {
        db.exec('PRAGMA busy_timeout = 5000');
        db.prepare('UPDATE sessions SET auth_at = auth_at - ?').run(minutes * 60_000);
      } finally {
        db.close();
      }
    },
    ageChanges(minutes = 31) {
      const db = new DatabaseSync(dbPath);
      try {
        db.exec('PRAGMA busy_timeout = 5000');
        db.prepare('UPDATE changes SET created_at = created_at - ?, expires_at = expires_at - ?').run(
          minutes * 60_000,
          minutes * 60_000,
        );
      } finally {
        db.close();
      }
    },
    logs: () => stderr,
    async stop() {
      child.removeAllListeners('exit');
      child.kill('SIGTERM');
      await new Promise<void>((r) => (child.exitCode !== null ? r() : child.once('exit', () => r())));
      await idp.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    },
  };
}

export interface Evil {
  /** Another site than the panel (`127.0.0.1`: cross-site). */
  readonly crossSite: string;
  /** The page served at `/` from now on. */
  html: string;
  /** Every request the attacker's server received. */
  readonly hits: string[];
  close(): Promise<void>;
}

/** A plain-HTTP server for the pages of a hostile site (the CSRF tests). */
export async function startEvil(): Promise<Evil> {
  const port = await freePort();
  const hits: string[] = [];
  const evil: Evil = {
    crossSite: `http://127.0.0.1:${port}`,
    html: '<!doctype html><title>evil</title>',
    hits,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
  const server: Server = createHttpServer((req, res) => {
    hits.push(`${req.method} ${req.url}`);
    res.writeHead(200, { 'content-type': 'text/html' }).end(evil.html);
  });
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', () => r()));
  return evil;
}
