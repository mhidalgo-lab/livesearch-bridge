// SPDX-License-Identifier: Apache-2.0
// End to end: `livesearch-bridge serve` as a child process on an ephemeral port against a temporary database seeded
// through the storage API, driven over HTTP with the MCP client and a device token.
import { type ChildProcess, spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateToken, KeyRing, seal, tokenExpiry } from '@livesearch-bridge/auth';
import { createSqlStorage, type NewAuditRow } from '@livesearch-bridge/storage';
import { openSqlite } from '@livesearch-bridge/storage-sqlite';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { silentLogger } from '../../../packages/core/src/index.ts';
import { FakeCollector } from '../../../packages/core/test/harness/fake-collector.ts';
import {
  FAKE_API_KEY,
  FAKE_ENVIRONMENT_ID,
  FAKE_STORE,
  FakeLiveSearch,
} from '../../../packages/core/test/harness/index.ts';
import { modernRpc, TASKS_CAPABILITY } from '../../../packages/core/test/harness/modern.ts';
import { main } from '../src/main.ts';
import { startServe } from '../src/serve.ts';
import { loadServeConfig } from '../src/serve-config.ts';
import { type FakeHttpServer, serveCollector, serveFake } from './fake-server.ts';

const ENTRY = fileURLToPath(new URL('../src/index.ts', import.meta.url));
const MASTER = Buffer.alloc(32, 42);
const fake = new FakeLiveSearch();
let upstream: FakeHttpServer;
let dir: string;

beforeAll(async () => {
  upstream = await serveFake(fake);
  dir = mkdtempSync(join(tmpdir(), 'lb-serve-'));
});
afterAll(async () => {
  await upstream.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

const audit = (): { audit: NewAuditRow } => ({
  audit: {
    at: 0,
    requestId: 'seed',
    userId: null,
    tokenId: null,
    workspaceId: null,
    scopes: [],
    action: 'admin',
    name: 'seed',
    target: null,
    argNames: [],
    upstreamRequests: 0,
    durationMs: 0,
    outcome: 'ok',
    keyFingerprint: null,
  },
});

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
  });
}

/** A database with one user, one device token and one stored workspace; sealed with `key`. */
async function seed(path: string, key: Buffer): Promise<{ token: string; adminToken: string }> {
  const driver = openSqlite(path);
  const storage = createSqlStorage(driver);
  await storage.migrate();
  const ring = await KeyRing.fromKeys([new Uint8Array(key)]);
  const now = Date.now();
  await storage.createUser(
    { id: 'u1', email: null, name: 'Ana', role: 'member', disabledAt: null, createdAt: now },
    audit(),
  );
  const gen = await generateToken();
  await storage.createToken(
    {
      id: 't1',
      userId: 'u1',
      name: 'e2e',
      scope: 'mcp',
      prefix: gen.prefix,
      hash: gen.hash,
      createdAt: now,
      expiresAt: tokenExpiry(now),
      lastUsedAt: null,
      revokedAt: null,
    },
    audit(),
  );
  await storage.createUser(
    { id: 'adm', email: null, name: 'Admin', role: 'admin', disabledAt: null, createdAt: now },
    audit(),
  );
  const adminGen = await generateToken();
  await storage.createToken(
    {
      id: 't2',
      userId: 'adm',
      name: 'e2e admin',
      scope: 'admin',
      prefix: adminGen.prefix,
      hash: adminGen.hash,
      createdAt: now,
      expiresAt: tokenExpiry(now),
      lastUsedAt: null,
      revokedAt: null,
    },
    audit(),
  );
  await storage.createCredential(
    {
      id: 'cr1',
      name: 'main-key',
      kind: 'storefront-key',
      sealed: await seal(ring, 'storefront-key', 'cr1', FAKE_API_KEY),
      hint: '…0001',
      status: 'unknown',
      statusCode: null,
      checkedAt: null,
      createdAt: now,
      updatedAt: now,
    },
    audit(),
  );
  await storage.createScope(
    {
      id: 'sc1',
      name: 'main',
      config: JSON.stringify({
        environment: 'production',
        api: 'catalog-service',
        environmentId: FAKE_ENVIRONMENT_ID,
        ...FAKE_STORE,
        customerGroup: '0',
      }),
      credentialId: 'cr1',
      createdAt: now,
      updatedAt: now,
    },
    audit(),
  );
  await storage.createWorkspace(
    {
      id: 'ws1',
      name: 'main',
      mode: 'stored',
      groups: ['core', 'search', 'catalog', 'diagnostics'],
      tools: null,
      callBudget: 20,
      dailyQuota: null,
      defaultScope: null,
      memberScopes: false,
      disabledAt: null,
      createdAt: now,
      updatedAt: now,
    },
    ['sc1'],
    audit(),
  );
  await storage.createGrant(
    {
      id: 'g1',
      workspaceId: 'ws1',
      userId: 'u1',
      scopes: null,
      groups: null,
      tools: null,
      callBudget: null,
      createdAt: now,
    },
    audit(),
  );
  await storage.close();
  return { token: gen.token, adminToken: adminGen.token };
}

interface Running {
  readonly child: ChildProcess;
  stderr(): string;
  exited(): Promise<number | null>;
}

function run(env: Record<string, string>): Running {
  let stderr = '';
  const child = spawn(process.execPath, ['--conditions=source', ENTRY, 'serve'], {
    env: { PATH: process.env['PATH'] ?? '', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stderr?.on('data', (d: Buffer) => {
    stderr += d.toString();
  });
  const exited = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)));
  return { child, stderr: () => stderr, exited: () => exited };
}

/** `fetch` cannot override Host, so this uses the raw client. */
async function statusWithHost(port: number, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path: '/readyz', headers: { host } }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.once('error', reject);
    req.end();
  });
}

async function waitHealthy(port: number, running: Running): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (running.child.exitCode !== null) throw new Error(`serve exited early: ${running.stderr()}`);
    try {
      const res = await fetch(`http://127.0.0.1:${port}/healthz`);
      if (res.status === 200) return;
    } catch {
      // not listening yet
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`serve did not start: ${running.stderr()}`);
}

describe('serve', () => {
  it('sends telemetry to the configured collector and flushes it on SIGTERM', async () => {
    const db = join(dir, 'telemetry.db');
    const { token } = await seed(db, MASTER);
    const port = await freePort();
    const collector = new FakeCollector();
    const otlp = await serveCollector(collector);
    const running = run({
      LB_MASTER_KEY: MASTER.toString('base64'),
      LB_DB_PATH: db,
      LB_SERVE_PORT: String(port),
      LB_TEST_ENDPOINT: upstream.endpoint,
      LB_OTLP_ENDPOINT: otlp.endpoint,
      LB_OTLP_HEADERS: 'x-collector-token=zq-collector-token',
    });
    try {
      await waitHealthy(port, running);
      const client = new Client({ name: 'e2e', version: '0.0.0' });
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp/main`), {
          requestInit: { headers: { authorization: `Bearer ${token}` } },
        }),
      );
      await client.callTool({ name: 'search_products', arguments: { phrase: 'tent' } });
      await client.close();
      running.child.kill('SIGTERM');
      await running.exited();
      // Windows has no signals: kill() ends the process at once, so nothing is flushed there.
      if (process.platform !== 'win32') {
        const span = collector.spans().find((x) => x.name === 'tools/call search_products');
        expect(collector.spans().some((x) => x.parentSpanId === span?.spanId)).toBe(true);
        expect(collector.total('lb.tool.calls', { 'gen_ai.tool.name': 'search_products' })).toBe(1);
        expect(collector.requests[0]?.headers['x-collector-token']).toBe('zq-collector-token');
        for (const canary of [token, 'u1', 'main', FAKE_API_KEY, FAKE_ENVIRONMENT_ID, '127.0.0.1:9']) {
          expect(collector.requests.map((x) => x.body).join(), canary).not.toContain(`"${canary}"`);
        }
      }
      expect(running.stderr()).not.toContain('zq-collector-token');
    } finally {
      running.child.kill('SIGKILL');
      await otlp.close();
    }
  }, 30_000);

  it('serves /healthz and one MCP tool over HTTP with a device token, then shuts down on SIGTERM', async () => {
    const db = join(dir, 'ok.db');
    const { token, adminToken } = await seed(db, MASTER);
    const port = await freePort();
    const running = run({
      LB_MASTER_KEY: MASTER.toString('base64'),
      LB_DB_PATH: db,
      LB_SERVE_PORT: String(port),
      LB_TEST_ENDPOINT: upstream.endpoint,
    });
    try {
      await waitHealthy(port, running);
      const ready = await fetch(`http://127.0.0.1:${port}/readyz`);
      expect(ready.status).toBe(200);
      // Not authenticated: refused.
      const anonymous = await fetch(`http://127.0.0.1:${port}/mcp/main`, { method: 'POST', body: '{}' });
      expect(anonymous.status).toBe(401);
      // Unknown host name: refused.
      expect(await statusWithHost(port, 'evil.example')).toBe(403);

      // The admin API is mounted and needs an admin-scope token; an mcp token (agent configurations) does not reach it.
      const auth = { authorization: `Bearer ${adminToken}` };
      const me = await fetch(`http://127.0.0.1:${port}/admin/v1/me`, { headers: auth });
      expect(me.status).toBe(200);
      expect(await me.text()).not.toContain(adminToken);
      expect((await fetch(`http://127.0.0.1:${port}/admin/v1/users`, { headers: auth })).status).toBe(200);
      expect(
        (
          await fetch(`http://127.0.0.1:${port}/admin/v1/me`, {
            headers: { authorization: `Bearer ${token}` },
          })
        ).status,
      ).toBe(401);
      expect((await fetch(`http://127.0.0.1:${port}/admin/v1/me`)).status).toBe(401);
      // ... and an admin token does not open an MCP workspace.
      expect(
        (
          await fetch(`http://127.0.0.1:${port}/mcp/main`, {
            method: 'POST',
            body: '{}',
            headers: { authorization: `Bearer ${adminToken}` },
          })
        ).status,
      ).toBe(401);

      const client = new Client({ name: 'e2e', version: '0.0.0' });
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp/main`), {
          requestInit: { headers: { authorization: `Bearer ${token}` } },
        }),
      );
      expect((await client.listTools()).tools.length).toBe(13);
      const r = (await client.callTool({ name: 'search_products', arguments: { phrase: 'tent' } })) as {
        content: Array<{ text: string }>;
      };
      expect(r.content[0]?.text).toMatch(/2 product\(s\) match/);
      const w = (await client.callTool({ name: 'whoami', arguments: { probe: false } })) as {
        content: Array<{ text: string }>;
      };
      expect(w.content[0]?.text).toContain('main');
      await client.close();

      // The audit row exists in the database the server wrote.
      const driver = openSqlite(db);
      const rows = await createSqlStorage(driver).queryAudit({ action: 'tool' });
      await driver.close();
      expect(rows.map((x) => x.name)).toContain('search_products');

      running.child.kill('SIGTERM');
      // Windows has no signals: kill() ends the process at once, so only POSIX can show a clean exit.
      const code = await running.exited();
      if (process.platform !== 'win32') expect(code).toBe(0);
      const log = running.stderr();
      expect(log).toContain('"msg":"serving"');
      expect(log).toContain('LB_TEST_ENDPOINT is set');
      expect(log).toContain('"msg":"request"');
      for (const secret of [MASTER.toString('base64'), FAKE_API_KEY, token])
        expect(log).not.toContain(secret);
    } finally {
      running.child.kill('SIGKILL');
    }
  });

  it('refuses to start when the database holds secrets sealed with a key that is not configured', async () => {
    const db = join(dir, 'alien.db');
    await seed(db, Buffer.alloc(32, 1));
    const running = run({
      LB_MASTER_KEY: MASTER.toString('base64'),
      LB_DB_PATH: db,
      LB_SERVE_PORT: String(await freePort()),
    });
    expect(await running.exited()).toBe(1);
    const log = running.stderr();
    expect(log).toMatch(
      /Configuration error: The database holds secrets sealed with master key id [0-9a-f]{8}/,
    );
    expect(log).toContain('Refusing to start');
    expect(log).not.toContain(MASTER.toString('base64'));
  });

  it('refuses to start without a master key and with a stdio-only setting', async () => {
    const a = run({ LB_DB_PATH: join(dir, 'none.db') });
    expect(await a.exited()).toBe(1);
    expect(a.stderr()).toMatch(/master key is required/);
    const b = run({ LB_MASTER_KEY: MASTER.toString('base64'), LB_API_KEY: 'x'.repeat(20) });
    expect(await b.exited()).toBe(1);
    expect(b.stderr()).toMatch(/Unknown setting LB_API_KEY/);
    expect(b.stderr()).not.toContain('x'.repeat(20));
  });
});

describe('doctor --remote against serve', () => {
  const check = async (url: string, token: string) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await main(['doctor', '--remote', url], {
      env: { LB_REMOTE_TOKEN: token },
      out: (t) => out.push(t),
      err: (t) => err.push(t),
    });
    return { code, out: out.join('\n'), err: err.join('\n') };
  };

  it('reports the server, the tools and the scopes, and tells a bad token and a bad workspace apart', async () => {
    const db = join(dir, 'doctor.db');
    const { token, adminToken } = await seed(db, MASTER);
    const handle = await startServe(
      loadServeConfig({
        LB_MASTER_KEY: MASTER.toString('base64'),
        LB_DB_PATH: db,
        LB_SERVE_PORT: String(await freePort()),
        LB_TEST_ENDPOINT: upstream.endpoint,
      }),
      { handleSignals: false, logger: silentLogger },
    );
    const base = `http://127.0.0.1:${handle.port}`;
    try {
      const ok = await check(`${base}/mcp/main`, token);
      expect(ok.err).toBe('');
      expect(ok.code).toBe(0);
      expect(ok.out).toContain('Token accepted.');
      expect(ok.out).toMatch(/Tools granted \(13\): .*search_products/);
      expect(ok.out).toMatch(/Workspace: main \(call budget 20/);
      expect(ok.out).toMatch(/main: production, catalog-service, store view .*\(default\)/);
      expect(ok.out).toContain('Connection check of the default scope: ok');
      expect(ok.out).not.toContain(token);
      expect(ok.out).not.toContain(FAKE_API_KEY);

      for (const bad of ['lbt_aaaaaaaa_wrong', adminToken]) {
        const refused = await check(`${base}/mcp/main`, bad);
        expect(refused.code).toBe(5);
        expect(refused.err).toContain('Unauthorized');
        expect(refused.err).not.toContain(bad);
      }
      const unknown = await check(`${base}/mcp/other`, token);
      expect(unknown.code).toBe(6);
      expect(unknown.err).toContain('Not found');
      const wrongPath = await check(`${base}/healthz`, token);
      expect(wrongPath.code).not.toBe(0);
    } finally {
      await handle.close();
    }
    const gone = await check(`${base}/mcp/main`, token);
    expect(gone.code).toBe(3);
    expect(gone.err).toContain('Unreachable');
  });
});

describe('closing serve with a task running', () => {
  it('stops the task and writes its audit row and outcome first', async () => {
    const db = join(dir, 'tasks-close.db');
    const { token } = await seed(db, MASTER);
    let sent = 0;
    const handle = await startServe(
      loadServeConfig({
        LB_MASTER_KEY: MASTER.toString('base64'),
        LB_DB_PATH: db,
        LB_SERVE_PORT: String(await freePort()),
        LB_TEST_ENDPOINT: upstream.endpoint,
      }),
      {
        handleSignals: false,
        logger: silentLogger,
        // Never answers: only the stop ends it.
        fetch: (_url, init) => {
          sent++;
          return new Promise((_, reject) => {
            init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
          });
        },
      },
    );
    const rpc = modernRpc((request) => {
      const headers = new Headers(request.headers);
      headers.set('authorization', `Bearer ${token}`);
      headers.delete('host');
      return request
        .text()
        .then((body) => fetch(`http://127.0.0.1:${handle.port}/mcp/main`, { method: 'POST', headers, body }));
    });
    const created = await rpc(
      'tools/call',
      { name: 'scan_listing_quality', arguments: { phrase: 'tent' } },
      TASKS_CAPABILITY,
    );
    expect(created.result).toMatchObject({ resultType: 'task' });
    await expect.poll(() => sent).toBe(1);
    await handle.close();
    const driver = openSqlite(db);
    const storage = createSqlStorage(driver);
    try {
      const rows = (await storage.queryAudit({ limit: 20 })).filter((r) => r.action === 'tool');
      expect(rows).toEqual([expect.objectContaining({ outcome: 'LB_CANCELLED', upstreamRequests: 1 })]);
      expect(await driver.all({ sql: 'SELECT status FROM mcp_tasks' })).toEqual([{ status: 'failed' }]);
    } finally {
      await storage.close();
    }
  });
});
