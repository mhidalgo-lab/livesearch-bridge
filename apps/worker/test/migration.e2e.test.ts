// SPDX-License-Identifier: Apache-2.0
// P4-08: a `serve` database moved to the built Worker (Miniflare, workerd, D1) with the real CLI commands. The old
// device tokens must work on the Worker and the credential must open under the Worker's master key, not the old one.
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KeyRing, open, seal } from '@livesearch-bridge/auth';
import { createSqlStorage } from '@livesearch-bridge/storage';
import { openSqlite } from '@livesearch-bridge/storage-sqlite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FAKE_API_KEY, FAKE_ENVIRONMENT_ID, FAKE_STORE } from '../../../packages/core/test/harness/index.ts';
import { adminCommand } from '../../cli/src/admin/index.ts';
import { randomKey, randomSecret, removeBundle, startWorker, type WorkerHarness } from './harness.ts';

afterAll(removeBundle);

const textOf = (result: unknown): string =>
  ((result as { content: Array<{ text: string }> }).content[0] as { text: string }).text;

describe('serve database to Worker', () => {
  const SECRET = randomSecret();
  const OLD_KEY = randomKey();
  let dir: string;
  let w: WorkerHarness;
  let env: Record<string, string>;
  let adminToken = '';
  let mcpToken = '';
  const exportedKeyBefore: { kid: string } = { kid: '' };

  const run = async (argv: string[], extra: { env?: Record<string, string>; remote?: boolean } = {}) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await adminCommand(
      argv,
      { env: extra.env ?? env, out: (t) => out.push(t), err: (t) => err.push(t) },
      {
        secrets: { readStdin: async () => '', prompt: () => undefined },
        remoteFetch: ((url: string | URL, init?: RequestInit) =>
          w.mf.dispatchFetch(String(url), init as never)) as unknown as typeof fetch,
      },
    );
    return { code, out: out.join('\n'), err: err.join('\n') };
  };

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'lb-migrate-'));
    const keyFile = join(dir, 'master.key');
    writeFileSync(keyFile, `${OLD_KEY}\n`);
    chmodSync(keyFile, 0o600);
    env = { LB_DB_PATH: join(dir, 'serve.db'), LB_MASTER_KEY_FILE: keyFile };
    w = await startWorker({ LB_BOOTSTRAP_SECRET: SECRET });
  });
  afterAll(async () => {
    await w.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  it('builds a local serve database with a credential, a scope and a workspace', async () => {
    const init = await run(['init', '--name', 'Ada', '--email', 'ada@example.com', '--json']);
    expect(init.code).toBe(0);
    const made = JSON.parse(init.out) as { adminToken: { token: string }; mcpToken: { token: string } };
    adminToken = made.adminToken.token;
    mcpToken = made.mcpToken.token;

    // Seed a credential, scope and workspace link directly (the credential check would call the upstream).
    const driver = openSqlite(env['LB_DB_PATH'] as string);
    const storage = createSqlStorage(driver);
    const ring = await KeyRing.fromText(OLD_KEY);
    exportedKeyBefore.kid = ring.sealingKid;
    const now = Date.now();
    const audit = {
      audit: {
        at: now,
        requestId: 'seed',
        userId: null,
        tokenId: null,
        workspaceId: null,
        scopes: [],
        action: 'admin' as const,
        name: 'seed',
        target: null,
        argNames: [],
        upstreamRequests: 0,
        durationMs: 0,
        outcome: 'ok',
        keyFingerprint: null,
      },
    };
    await storage.createCredential(
      {
        id: 'cred-north',
        name: 'north',
        kind: 'storefront-key',
        sealed: await seal(ring, 'storefront-key', 'cred-north', FAKE_API_KEY),
        hint: '…0001',
        status: 'ok',
        statusCode: null,
        checkedAt: now,
        createdAt: now,
        updatedAt: now,
      },
      audit,
    );
    await storage.createScope(
      {
        id: 'scope-north',
        name: 'north-scope',
        config: JSON.stringify({
          api: 'catalog-service',
          environment: 'production',
          environmentId: FAKE_ENVIRONMENT_ID,
          ...FAKE_STORE,
          customerGroup: '0',
        }),
        credentialId: 'cred-north',
        createdAt: now,
        updatedAt: now,
      },
      audit,
    );
    const workspace = (await storage.listWorkspaces())[0];
    await storage.setWorkspaceScopes(workspace?.id as string, ['scope-north'], now, audit);
    await storage.close();
  });

  it('exports an encrypted bundle (mode 0600) and a separate transfer key file', async () => {
    const bundle = join(dir, 'bundle.json');
    const keyFile = join(dir, 'transfer.key');
    const r = await run(['export', '--out', bundle, '--key-file', keyFile]);
    expect(r.code).toBe(0);
    expect(r.out).toContain('1 credentials');
    const text = readFileSync(bundle, 'utf8');
    const key = readFileSync(keyFile, 'utf8').trim();
    expect(text).not.toContain(FAKE_API_KEY);
    expect(text).not.toContain(adminToken);
    expect(text).not.toContain(key);
    expect(r.out + r.err).not.toContain(key);
    if (process.platform !== 'win32') {
      expect(statSync(bundle).mode & 0o777).toBe(0o600);
      expect(statSync(keyFile).mode & 0o777).toBe(0o600);
    }
    // A second export never overwrites.
    expect((await run(['export', '--out', bundle])).code).toBe(2);
  });

  it('imports it into the Worker with the bootstrap secret from a file', async () => {
    const secretFile = join(dir, 'bootstrap.secret');
    writeFileSync(secretFile, `${SECRET}\n`);
    const common = ['--url', 'http://localhost:8787', '--bundle', join(dir, 'bundle.json')];
    // A wrong transfer key is refused and nothing is written.
    const wrongKeyFile = join(dir, 'wrong.key');
    writeFileSync(
      wrongKeyFile,
      `${randomKey().replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')}\n`,
    );
    const wrong = await run([
      'import',
      ...common,
      '--key-file',
      wrongKeyFile,
      '--bootstrap-secret-file',
      secretFile,
    ]);
    expect(wrong.code).toBe(1);
    expect((await w.request('/admin/v1/me', { token: adminToken })).status).toBe(401);

    const ok = await run([
      'import',
      ...common,
      '--key-file',
      join(dir, 'transfer.key'),
      '--bootstrap-secret-file',
      secretFile,
      '--json',
    ]);
    expect(ok.err).toBe('');
    expect(ok.code).toBe(0);
    const result = JSON.parse(ok.out) as { imported: Record<string, number>; sealedUnder: string };
    expect(result.imported).toMatchObject({ users: 1, credentials: 1, scopes: 1, workspaces: 1, tokens: 2 });
    const workerRing = await KeyRing.fromText(w.vars['LB_MASTER_KEY'] as string);
    expect(result.sealedUnder).toBe(workerRing.sealingKid);
    expect(result.sealedUnder).not.toBe(exportedKeyBefore.kid);
    expect(JSON.stringify(result)).not.toContain(FAKE_API_KEY);
  });

  it('the old device tokens work on the Worker and the credential opens under the new key', async () => {
    const me = await w.json<{ user: { email: string } }>('/admin/v1/me', { token: adminToken });
    expect(me.status).toBe(200);
    expect(me.body.user.email).toBe('ada@example.com');
    expect((await w.request('/admin/v1/me', { token: mcpToken })).status).toBe(401);

    const client = await w.connect('default', mcpToken);
    expect(textOf(await client.callTool({ name: 'whoami', arguments: {} }))).toContain('north-scope');
    const before = w.fake.requests.length;
    const found = textOf(await client.callTool({ name: 'search_products', arguments: { phrase: 'tent' } }));
    expect(found.toLowerCase()).toContain('tent');
    // The fake saw the original storefront key, so the Worker opened the re-sealed credential.
    const upstream = w.fake.requests.slice(before);
    expect(upstream.length).toBeGreaterThan(0);
    expect(upstream.every((r) => r.headers['x-api-key'] === FAKE_API_KEY)).toBe(true);

    const credentials = await w.json<{ items: Array<{ name: string; hint: string }> }>(
      '/admin/v1/credentials',
      {
        token: adminToken,
      },
    );
    expect(credentials.body.items.map((c) => c.name)).toEqual(['north']);
    expect(JSON.stringify(credentials.body)).not.toContain(FAKE_API_KEY);
  });

  it('refuses a second import, and a bootstrap, once the Worker has users', async () => {
    const r = await run([
      'import',
      '--url',
      'http://localhost:8787',
      '--bundle',
      join(dir, 'bundle.json'),
      '--key-file',
      join(dir, 'transfer.key'),
      '--bootstrap-secret-file',
      join(dir, 'bootstrap.secret'),
    ]);
    expect(r.code).toBe(1);
    expect(r.err).toContain('LB_ADMIN_CONFLICT');
    expect(existsSync(join(dir, 'bundle.json'))).toBe(true);
  });
});
