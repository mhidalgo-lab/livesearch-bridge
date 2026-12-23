// SPDX-License-Identifier: Apache-2.0
// `admin export` and `admin import` (P4-08): files, modes, where the secrets come from, and the refusals.
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { generateTransferKey, KeyRing, open, seal } from '@livesearch-bridge/auth';
import { createSqlStorage } from '@livesearch-bridge/storage';
import { openSqlite } from '@livesearch-bridge/storage-sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { adminCommand } from '../src/admin/index.ts';
import type { SecretSource } from '../src/admin/secret-input.ts';
import { FAKE_API_KEY, FAKE_ENVIRONMENT_ID, FAKE_STORE, removeDir, tempDir } from './admin/harness.ts';

const key = (): string => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
let dir: string;
let env: Record<string, string>;
let masterKey: string;
beforeEach(async () => {
  dir = tempDir();
  masterKey = key();
  const keyFile = join(dir, 'master.key');
  writeFileSync(keyFile, `${masterKey}\n`);
  chmodSync(keyFile, 0o600);
  env = { LB_DB_PATH: join(dir, 'team.db'), LB_MASTER_KEY_FILE: keyFile };
});
afterEach(() => removeDir(dir));

interface Run {
  code: number;
  out: string;
  err: string;
}
async function admin(
  argv: string[],
  options: {
    env?: Record<string, string | undefined>;
    prompts?: Record<string, string>;
    remoteFetch?: typeof fetch;
    transfer?: Record<string, unknown>;
  } = {},
): Promise<Run> {
  const out: string[] = [];
  const err: string[] = [];
  const secrets: SecretSource = {
    readStdin: async () => '',
    prompt: (label) =>
      options.prompts?.[label] === undefined ? undefined : Promise.resolve(options.prompts[label]),
  };
  const code = await adminCommand(
    argv,
    { env: options.env ?? env, out: (t) => out.push(t), err: (t) => err.push(t) },
    {
      secrets,
      ...(options.remoteFetch === undefined ? {} : { remoteFetch: options.remoteFetch }),
      ...options.transfer,
    },
  );
  return { code, out: out.join('\n'), err: err.join('\n') };
}

/** A database with an owner, a credential, a scope and a workspace. */
async function seed(): Promise<{ adminToken: string; mcpToken: string }> {
  const init = await admin(['init', '--name', 'Ada', '--json']);
  expect(init.code).toBe(0);
  const made = JSON.parse(init.out) as { adminToken: { token: string }; mcpToken: { token: string } };
  const storage = createSqlStorage(openSqlite(env['LB_DB_PATH'] as string));
  const ring = await KeyRing.fromText(masterKey);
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
      id: 'cred1',
      name: 'north',
      kind: 'storefront-key',
      sealed: await seal(ring, 'storefront-key', 'cred1', FAKE_API_KEY),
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
      id: 'scope1',
      name: 'north-scope',
      config: JSON.stringify({
        api: 'catalog-service',
        environment: 'production',
        environmentId: FAKE_ENVIRONMENT_ID,
        ...FAKE_STORE,
        customerGroup: '0',
      }),
      credentialId: 'cred1',
      createdAt: now,
      updatedAt: now,
    },
    audit,
  );
  await storage.close();
  return { adminToken: made.adminToken.token, mcpToken: made.mcpToken.token };
}

describe('admin export', () => {
  it('writes an encrypted bundle and a separate key file, both mode 0600, and never prints the key', async () => {
    await seed();
    const bundle = join(dir, 'b.json');
    const keyFile = join(dir, 'k.txt');
    const r = await admin(['export', '--out', bundle, '--key-file', keyFile]);
    expect(r.code).toBe(0);
    const transferKey = readFileSync(keyFile, 'utf8').trim();
    expect(transferKey).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(r.out + r.err).not.toContain(transferKey);
    const text = readFileSync(bundle, 'utf8');
    expect(text).not.toContain(FAKE_API_KEY);
    expect(JSON.parse(text)).toMatchObject({ format: 'livesearch-bridge-transfer', version: 1 });
    if (process.platform !== 'win32') {
      expect(statSync(bundle).mode & 0o777).toBe(0o600);
      expect(statSync(keyFile).mode & 0o777).toBe(0o600);
    }
  });

  it('prints the transfer key once on stderr (never stdout) when no key file is given', async () => {
    await seed();
    const r = await admin(['export', '--out', join(dir, 'b.json')]);
    expect(r.code).toBe(0);
    expect(r.err).toMatch(/[A-Za-z0-9_-]{43}/);
    expect(r.out).not.toMatch(/[A-Za-z0-9_-]{43}/);
  });

  it('records the export in the local audit log, and refuses to overwrite a file', async () => {
    await seed();
    const bundle = join(dir, 'b.json');
    expect((await admin(['export', '--out', bundle])).code).toBe(0);
    const again = await admin(['export', '--out', bundle]);
    expect(again.code).toBe(2);
    expect(again.err).toContain('already exists');
    const storage = createSqlStorage(openSqlite(env['LB_DB_PATH'] as string));
    expect((await storage.queryAudit({ action: 'admin' })).map((a) => a.name)).toContain('database.export');
    await storage.close();
  });

  it('checks both targets before writing either, and leaves no key file when the bundle cannot be written', async () => {
    await seed();
    const keyFile = join(dir, 'k.txt');
    // The bundle path exists: nothing is written, not even the key file.
    const bundle = join(dir, 'b.json');
    writeFileSync(bundle, 'x');
    const taken = await admin(['export', '--out', bundle, '--key-file', keyFile]);
    expect(taken.code).toBe(2);
    expect(existsSync(keyFile)).toBe(false);
    // The key path exists: the bundle is not written.
    const fresh = join(dir, 'fresh.json');
    const takenKey = join(dir, 'taken.key');
    writeFileSync(takenKey, 'x');
    expect((await admin(['export', '--out', fresh, '--key-file', takenKey])).code).toBe(2);
    expect(existsSync(fresh)).toBe(false);
    // A folder that does not exist is refused up front.
    const missing = await admin(['export', '--out', join(dir, 'nope', 'b.json')]);
    expect(missing.code).toBe(2);
    expect(missing.err).toContain('folder');
    // The bundle write fails after the key file was written: the key file is removed.
    rmSync(takenKey);
    const writeNew = async (path: string, data: string): Promise<void> => {
      if (path === fresh) throw new Error('disk full');
      writeFileSync(path, data);
    };
    const failed = await admin(['export', '--out', fresh, '--key-file', keyFile], { transfer: { writeNew } });
    expect(failed.code).toBe(1);
    expect(existsSync(keyFile)).toBe(false);
  });

  it('says to stop serve, that revoked tokens come back, and does not claim mode 0600 on Windows', async () => {
    await seed();
    const posix = await admin(['export', '--out', join(dir, 'b1.json')], { transfer: { platform: 'linux' } });
    expect(posix.out).toContain('Stop serve while exporting');
    expect(posix.out).toContain('revoked on this server');
    expect(posix.out).toContain('mode 0600');
    const win = await admin(['export', '--out', join(dir, 'b2.json')], { transfer: { platform: 'win32' } });
    expect(win.out).not.toContain('mode 0600)');
    expect(win.out).toContain('Windows');
  });

  it.each([
    [['export']],
    [['export', '--out', 'x', '--server', 'https://example.com']],
    [['export', '--out', 'x', '--key-file', 'x']],
    [['export', '--out', 'x', '--url', 'https://example.com']],
  ])('refuses a bad command line %j', async (argv) => {
    const r = await admin(argv);
    expect(r.code).toBe(2);
  });

  it('refuses a database whose credential the configured key cannot open', async () => {
    await seed();
    const keyFile = join(dir, 'other.key');
    writeFileSync(keyFile, `${key()}\n`);
    chmodSync(keyFile, 0o600);
    const r = await admin(['export', '--out', join(dir, 'b.json')], {
      env: { ...env, LB_MASTER_KEY_FILE: keyFile },
    });
    expect(r.code).toBe(1);
    expect(r.err).toContain('north');
  });
});

describe('admin import', () => {
  async function exported() {
    const tokens = await seed();
    const bundle = join(dir, 'b.json');
    const keyFile = join(dir, 'k.txt');
    expect((await admin(['export', '--out', bundle, '--key-file', keyFile])).code).toBe(0);
    return { ...tokens, bundle, keyFile };
  }

  it('--local writes an empty database, re-sealing under its own key', async () => {
    const { bundle, keyFile } = await exported();
    const newKey = key();
    const newKeyFile = join(dir, 'new.key');
    writeFileSync(newKeyFile, `${newKey}\n`);
    chmodSync(newKeyFile, 0o600);
    const target = { LB_DB_PATH: join(dir, 'new.db'), LB_MASTER_KEY_FILE: newKeyFile };
    const r = await admin(['import', '--local', '--bundle', bundle, '--key-file', keyFile, '--json'], {
      env: target,
    });
    expect(r.code).toBe(0);
    const storage = createSqlStorage(openSqlite(target.LB_DB_PATH));
    const ring = await KeyRing.fromText(newKey);
    const credential = await storage.getCredential('cred1');
    expect((await open(ring, 'storefront-key', 'cred1', credential?.sealed ?? '')).reveal()).toBe(
      FAKE_API_KEY,
    );
    await storage.close();
    // Importing again is refused.
    const second = await admin(['import', '--local', '--bundle', bundle, '--key-file', keyFile], {
      env: target,
    });
    expect(second.code).toBe(1);
    expect(second.err).toContain('LB_ADMIN_CONFLICT');
  });

  it('never carries writes over, and says that they are off (ADR-0021)', async () => {
    await seed();
    const source = createSqlStorage(openSqlite(env['LB_DB_PATH'] as string));
    const [ws] = await source.listWorkspaces();
    await source.updateWorkspace(ws?.id ?? '', { writePolicy: 'requester' }, Date.now(), {
      audit: {
        at: Date.now(),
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
    await source.close();
    const bundle = join(dir, 'w.json');
    const keyFile = join(dir, 'w-key.txt');
    expect((await admin(['export', '--out', bundle, '--key-file', keyFile])).code).toBe(0);
    const target = { LB_DB_PATH: join(dir, 'w-new.db'), LB_MASTER_KEY: masterKey };
    const r = await admin(['import', '--local', '--bundle', bundle, '--key-file', keyFile], { env: target });
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain('Writes are off on the new host (1 workspaces had a write policy');
    const storage = createSqlStorage(openSqlite(target.LB_DB_PATH));
    expect((await storage.listWorkspaces()).map((w) => w.writePolicy)).toEqual(['off']);
    await storage.close();
  });

  it('carries a grant quota over (ADR-0026)', async () => {
    await seed();
    const source = createSqlStorage(openSqlite(env['LB_DB_PATH'] as string));
    const [grant] = await source.listGrants();
    await source.updateGrant(
      grant?.id ?? '',
      { dailyQuota: 321 },
      {
        audit: {
          at: Date.now(),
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
      },
    );
    await source.close();
    const bundle = join(dir, 'q.json');
    const keyFile = join(dir, 'q-key.txt');
    expect((await admin(['export', '--out', bundle, '--key-file', keyFile])).code).toBe(0);
    const target = { LB_DB_PATH: join(dir, 'q-new.db'), LB_MASTER_KEY: masterKey };
    const r = await admin(['import', '--local', '--bundle', bundle, '--key-file', keyFile], { env: target });
    expect(r.code, r.err).toBe(0);
    const storage = createSqlStorage(openSqlite(target.LB_DB_PATH));
    expect((await storage.listGrants()).map((g) => g.dailyQuota)).toEqual([321]);
    await storage.close();
  });

  it('sends the secrets in headers only, never in the URL or the body, and reads the secret from the environment', async () => {
    const { bundle, keyFile } = await exported();
    const seen: Array<{ url: string; headers: Headers; body: string }> = [];
    const remoteFetch = (async (url: string, init: RequestInit) => {
      seen.push({ url, headers: new Headers(init.headers), body: String(init.body) });
      return Response.json(
        {
          imported: { users: 1, credentials: 1, scopes: 1, workspaces: 1, grants: 1, tokens: 2 },
          sealedUnder: 'abcd1234',
        },
        { status: 201 },
      );
    }) as unknown as typeof fetch;
    const secret = `s-${crypto.randomUUID()}-${crypto.randomUUID()}`;
    const r = await admin(
      ['import', '--url', 'https://worker.example.com', '--bundle', bundle, '--key-file', keyFile],
      {
        env: { ...env, LB_BOOTSTRAP_SECRET: secret },
        remoteFetch,
      },
    );
    expect(r.code).toBe(0);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toBe('https://worker.example.com/admin/v1/bootstrap');
    expect(seen[0]?.headers.get('lb-bootstrap-secret')).toBe(secret);
    expect(seen[0]?.headers.get('lb-transfer-key')).toBe(readFileSync(keyFile, 'utf8').trim());
    expect(seen[0]?.body).not.toContain(secret);
    expect(seen[0]?.url).not.toContain(secret);
    expect(r.out + r.err).not.toContain(secret);
    // The report says how many device tokens came across.
    expect(r.out).toContain('2 device tokens were carried over');
  });

  it('names --url, not --server, when the Worker URL is bad', async () => {
    const { bundle, keyFile } = await exported();
    const r = await admin(
      ['import', '--url', 'http://worker.example.com', '--bundle', bundle, '--key-file', keyFile],
      { env: { ...env, LB_BOOTSTRAP_SECRET: 'x'.repeat(40) } },
    );
    expect(r.code).not.toBe(0);
    expect(r.err).toContain('--url must use https');
    expect(r.err).not.toContain('--server');
  });

  it('asks for the secrets on a hidden prompt when there is no file or variable, and says so when there is no terminal', async () => {
    const { bundle } = await exported();
    const remoteFetch = (async () =>
      Response.json({ imported: {}, sealedUnder: 'x' }, { status: 201 })) as unknown as typeof fetch;
    const base = ['import', '--url', 'https://worker.example.com', '--bundle', bundle];
    const none = await admin(base, { remoteFetch });
    expect(none.code).toBe(2);
    const prompted = await admin(base, {
      remoteFetch,
      prompts: { 'Transfer key': generateTransferKey(), 'Bootstrap secret': 'x'.repeat(40) },
    });
    expect(prompted.code).toBe(0);
  });

  it('takes no secret as an argument value', async () => {
    const { bundle, keyFile } = await exported();
    for (const flag of ['--bootstrap-secret=abc', '--secret', '--transfer-key', '--key=abc']) {
      const r = await admin([
        'import',
        '--url',
        'https://worker.example.com',
        '--bundle',
        bundle,
        '--key-file',
        keyFile,
        flag,
      ]);
      expect(r.code).toBe(2);
    }
  });

  it('does not follow redirects, refuses clear-text http to a remote host, and needs exactly one target', async () => {
    const { bundle, keyFile } = await exported();
    const redirect = (async () =>
      new Response(null, {
        status: 302,
        headers: { location: 'https://elsewhere.example' },
      })) as unknown as typeof fetch;
    const secretEnv = { ...env, LB_BOOTSTRAP_SECRET: 'x'.repeat(40) };
    const a = await admin(
      ['import', '--url', 'https://worker.example.com', '--bundle', bundle, '--key-file', keyFile],
      {
        env: secretEnv,
        remoteFetch: redirect,
      },
    );
    expect(a.code).toBe(1);
    expect(a.err).toContain('redirect');
    const b = await admin(
      ['import', '--url', 'http://worker.example.com', '--bundle', bundle, '--key-file', keyFile],
      {
        env: secretEnv,
      },
    );
    expect(b.code).toBe(1);
    const c = await admin(['import', '--bundle', bundle, '--key-file', keyFile]);
    expect(c.code).toBe(2);
    const d = await admin([
      'import',
      '--local',
      '--url',
      'https://worker.example.com',
      '--bundle',
      bundle,
      '--key-file',
      keyFile,
    ]);
    expect(d.code).toBe(2);
  });

  it('reports a refusal of the server with its own code and never the secrets', async () => {
    const { bundle, keyFile } = await exported();
    const refuse = (async () =>
      Response.json(
        { error: { code: 'unauthorized', message: 'A valid bootstrap secret is required.' } },
        { status: 401 },
      )) as unknown as typeof fetch;
    const secret = 'y'.repeat(40);
    const r = await admin(
      ['import', '--url', 'https://worker.example.com', '--bundle', bundle, '--key-file', keyFile],
      {
        env: { ...env, LB_BOOTSTRAP_SECRET: secret },
        remoteFetch: refuse,
      },
    );
    expect(r.code).toBe(1);
    expect(r.err).toContain('unauthorized');
    expect(r.err).not.toContain(secret);
  });

  it('reads the bootstrap secret from a file', async () => {
    const { bundle, keyFile } = await exported();
    mkdirSync(join(dir, 's'));
    const secretFile = join(dir, 's', 'secret');
    const secret = 'z'.repeat(40);
    writeFileSync(secretFile, `${secret}\n`);
    let sent = '';
    const remoteFetch = (async (_u: string, init: RequestInit) => {
      sent = new Headers(init.headers).get('lb-bootstrap-secret') ?? '';
      return Response.json({ imported: {}, sealedUnder: 'x' }, { status: 201 });
    }) as unknown as typeof fetch;
    const r = await admin(
      [
        'import',
        '--url',
        'https://worker.example.com',
        '--bundle',
        bundle,
        '--key-file',
        keyFile,
        '--bootstrap-secret-file',
        secretFile,
      ],
      { remoteFetch },
    );
    expect(r.code).toBe(0);
    expect(sent).toBe(secret);
  });
});
