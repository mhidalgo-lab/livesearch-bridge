// SPDX-License-Identifier: Apache-2.0
import { chmodSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { generateToken, KeyRing, open } from '@livesearch-bridge/auth';
import { CORE_TOOLS, silentLogger } from '@livesearch-bridge/core';
import { createSqlStorage } from '@livesearch-bridge/storage';
import { openSqlite } from '@livesearch-bridge/storage-sqlite';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { adminCommand, rotateKeysCommand } from '../src/admin/index.ts';
import { localApp, localOperator, openLocal } from '../src/admin/local.ts';
import type { SecretSource } from '../src/admin/secret-input.ts';
import { main } from '../src/main.ts';
import {
  FAKE_API_KEY,
  FAKE_ENVIRONMENT_ID,
  FakeLiveSearch,
  MASTER_KEY,
  removeDir,
  tempDir,
} from './admin/harness.ts';

let dir: string;
let env: Record<string, string>;
beforeEach(() => {
  dir = tempDir();
  const keyFile = join(dir, 'master.key');
  writeFileSync(keyFile, `${MASTER_KEY}\n`);
  chmodSync(keyFile, 0o600);
  env = { LB_DB_PATH: join(dir, 'team.db'), LB_MASTER_KEY_FILE: keyFile };
});
afterEach(() => removeDir(dir));

interface Run {
  code: number;
  out: string;
  err: string;
  json: any;
}
async function admin(
  argv: string[],
  options: {
    fake?: FakeLiveSearch;
    stdin?: string;
    env?: Record<string, string | undefined>;
    remoteFetch?: typeof fetch;
  } = {},
): Promise<Run> {
  const out: string[] = [];
  const err: string[] = [];
  const secrets: SecretSource = {
    readStdin: async () => options.stdin ?? '',
    prompt: () => undefined,
  };
  const code = await adminCommand(
    argv,
    { env: options.env ?? env, out: (t) => out.push(t), err: (t) => err.push(t) },
    {
      secrets,
      ...(options.fake === undefined ? {} : { fetch: options.fake.fetch }),
      ...(options.remoteFetch === undefined ? {} : { remoteFetch: options.remoteFetch }),
    },
  );
  const text = out.join('\n');
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { code, out: text, err: err.join('\n'), json };
}

const SCOPE_FLAGS = ['--api', 'search', '--environment-id', FAKE_ENVIRONMENT_ID];

describe('admin setup-code', () => {
  it('prints a one-time code for an owner, once, and refuses a member', async () => {
    await admin(['init', '--name', 'Ada', '--email', 'ada@example.com', '--json']);
    const made = await admin(['setup-code', '--minutes', '10', '--json']);
    expect(made.code).toBe(0);
    expect(made.json.code).toMatch(/^lbs_[A-Za-z0-9_-]{43}$/);
    expect(made.json.expiresAt - Date.now()).toBeLessThanOrEqual(10 * 60_000);
    const forUser = await admin(['setup-code', '--user', 'ada@example.com', '--json']);
    expect(forUser.code).toBe(0);
    expect(forUser.json.userId).toBeTruthy();
    const human = await admin(['setup-code']);
    expect(human.out).toMatch(/lbs_/);
    expect(human.out).toMatch(/\/auth\/setup/);
    const bad = await admin(['setup-code', '--minutes', '1']);
    expect(bad.code).toBe(2);
  });
});

describe('admin init', () => {
  it('creates the owner, a workspace, a grant and a device token, once', async () => {
    const r = await admin([
      'init',
      '--name',
      'Ada',
      '--email',
      'Ada@Example.com',
      '--workspace',
      'team',
      '--json',
    ]);
    expect(r.code).toBe(0);
    expect(r.json.user).toMatchObject({ name: 'Ada', email: 'ada@example.com', role: 'owner' });
    expect(r.json.workspace.name).toBe('team');
    expect(r.json.adminToken.token).toMatch(/^lbt_[a-z2-7]{8}_/);
    expect(r.json.mcpToken.token).toMatch(/^lbt_[a-z2-7]{8}_/);
    expect(r.json.adminToken).toMatchObject({ scope: 'admin' });
    expect(r.json.mcpToken).toMatchObject({ scope: 'mcp' });
    expect(r.json.adminToken.token).not.toBe(r.json.mcpToken.token);
    expect(r.json.setupCode.code).toMatch(/^lbs_[A-Za-z0-9_-]{43}$/);

    const second = await admin(['init']);
    expect(second.code).toBe(2);
    expect(second.err).toMatch(/already has users/);

    const driver = openSqlite(env['LB_DB_PATH'] as string);
    const storage = createSqlStorage(driver);
    expect((await storage.listUsers()).map((u) => u.role)).toEqual(['owner']);
    expect(await storage.listGrants()).toHaveLength(1);
    const tokens = await storage.listTokens();
    expect(tokens.map((t) => t.scope).sort()).toEqual(['admin', 'mcp']);
    expect(tokens.every((t) => /^[0-9a-f]{64}$/.test(t.hash))).toBe(true);
    expect((await storage.queryAudit({ action: 'admin' })).map((a) => a.name).sort()).toEqual([
      'grant.create',
      'setup-code.create',
      'token.create',
      'token.create',
      'user.create',
      'workspace.create',
    ]);
    await storage.close();
  });

  it('prints both tokens, labelled, in the human output', async () => {
    const r = await admin(['init', '--workspace', 'team']);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/ADMIN token \(scope admin[^\n]*\n(lbt_\S+)/);
    expect(r.out).toMatch(/MCP token \(scope mcp[^\n]*\n(lbt_\S+)/);
    expect(r.out).toMatch(/LB_ADMIN_TOKEN/);
  });

  it('validates the name, email and workspace like the API and writes nothing when they are bad', async () => {
    for (const args of [
      ['--name', 'Ada\u001b[2J'],
      ['--name', 'x'.repeat(101)],
      ['--email', 'not-an-email'],
      ['--email', 'a b@example.com'],
      ['--workspace', 'Bad Name'],
    ]) {
      const r = await admin(['init', ...args]);
      expect(r.code, args.join(' ')).toBe(2);
      expect(r.err).not.toContain('\u001b');
    }
    // Refused before the database is even opened.
    expect(existsSync(env['LB_DB_PATH'] as string)).toBe(false);
    expect((await admin(['init', '--name', 'Ada'])).code).toBe(0);
  });

  it('is atomic: a concurrent init leaves one owner, one pair of tokens and no half-written state', async () => {
    const results = await Promise.all([admin(['init', '--name', 'A']), admin(['init', '--name', 'B'])]);
    expect(results.map((r) => r.code).filter((c) => c === 0)).toHaveLength(1);
    const driver = openSqlite(env['LB_DB_PATH'] as string);
    const storage = createSqlStorage(driver);
    expect(await storage.listUsers()).toHaveLength(1);
    expect(await storage.listTokens()).toHaveLength(2);
    expect(await storage.listGrants()).toHaveLength(1);
    await storage.close();
  });

  it('refuses without a master key and says how to make one', async () => {
    const r = await admin(['init'], { env: { LB_DB_PATH: env['LB_DB_PATH'] } });
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/openssl rand/);
  });
});

describe('admin commands on a local database', () => {
  beforeEach(async () => {
    expect((await admin(['init', '--workspace', 'team'])).code).toBe(0);
  });

  it('reads the key from stdin, checks it, and never prints it', async () => {
    const fake = new FakeLiveSearch();
    const probe = join(dir, 'probe.json');
    writeFileSync(probe, JSON.stringify({ api: 'search', environmentId: FAKE_ENVIRONMENT_ID }));
    const created = await admin(
      ['credentials', 'create', '--name', 'main', '--key-stdin', '--file', probe, '--json'],
      { fake, stdin: `${FAKE_API_KEY}\n` },
    );
    expect(created.code).toBe(0);
    expect(created.json).toMatchObject({ name: 'main', status: 'ok', check: { ok: true } });
    expect(created.out + created.err).not.toContain(FAKE_API_KEY);

    const list = await admin(['credentials', 'list', '--json']);
    expect(list.json.items).toHaveLength(1);
    expect(list.out).not.toContain(FAKE_API_KEY);
    expect(list.out).not.toContain('sealed');

    // the stored value opens with the master key
    const local = await openLocal(env, () => undefined);
    const row = (await local.storage.listCredentials())[0];
    expect(
      (
        await open(
          local.ring,
          'storefront-key',
          row?.id ?? '',
          (await local.storage.listSealedPage(null, 5))[0]?.sealed ?? '',
        )
      ).reveal(),
    ).toBe(FAKE_API_KEY);
    await local.close();
  });

  it('prints a human table and fails the command when a check fails', async () => {
    const fake = new FakeLiveSearch();
    // A Commerce scope needs a credential, so the key is stored first and the scope save runs the check.
    expect(
      (
        await admin(['credentials', 'create', '--name', 'old', '--key-stdin'], {
          stdin: 'lb-revoked-key-0000\n',
        })
      ).code,
    ).toBe(0);
    const bad = await admin(['scopes', 'create', '--name', 'shop', ...SCOPE_FLAGS, '--credential', 'old'], {
      fake,
    });
    expect(bad.code).toBe(1);
    expect(bad.out).toMatch(/failed LB_UPSTREAM_FORBIDDEN/);
    expect(bad.out).not.toContain('lb-revoked-key-0000');
    const table = await admin(['credentials', 'list']);
    expect(table.out).toMatch(/NAME\s+HINT\s+STATUS/);
    expect(table.out).toMatch(/old .*failed/);
    const test = await admin(['credentials', 'test', 'old', '--scope', 'shop', '--json'], { fake });
    expect(test.code).toBe(1);
    expect(test.json.code).toBe('LB_UPSTREAM_FORBIDDEN');
    const fixed = await admin(['credentials', 'set-key', 'old', '--key-stdin', '--scope', 'shop', '--json'], {
      fake,
      stdin: FAKE_API_KEY,
    });
    expect(fixed.code).toBe(0);
    expect(fixed.json.status).toBe('ok');
  });

  it('manages users, tokens, scopes, workspaces and grants end to end', async () => {
    const user = await admin(['users', 'create', '--name', 'Bo', '--email', 'bo@example.com', '--json']);
    expect(user.json.role).toBe('member');
    expect(
      (await admin(['tokens', 'create', 'bo@example.com', '--name', 'laptop', '--days', '7', '--json'])).json
        .token,
    ).toMatch(/^lbt_/);
    expect((await admin(['tokens', 'list', 'bo@example.com', '--json'])).json.items).toHaveLength(1);
    const prefix = (await admin(['tokens', 'list', 'bo@example.com', '--json'])).json.items[0].prefix;
    expect((await admin(['tokens', 'revoke', prefix, '--user', 'bo@example.com', '--json'])).json).toEqual({
      ok: true,
    });
    expect((await admin(['tokens', 'revoke-all', 'bo@example.com', '--json'])).json.revoked).toBe(0);

    const fake = new FakeLiveSearch();
    await admin(['credentials', 'create', '--name', 'main', '--key-stdin'], { stdin: FAKE_API_KEY });
    const keyless = await admin(['scopes', 'create', '--name', 'shop', ...SCOPE_FLAGS]);
    expect(keyless.code).toBe(1);
    expect(keyless.err).toMatch(/needs a credential/);
    const scoped = await admin(
      [
        'scopes',
        'create',
        '--name',
        'shop',
        ...SCOPE_FLAGS,
        '--store-code',
        'main_website_store',
        '--credential',
        'main',
        '--json',
      ],
      { fake },
    );
    expect(scoped.json.name).toBe('shop');
    const updated = await admin(['scopes', 'update', 'shop', '--customer-group', '2', '--json'], { fake });
    expect(updated.json.config.customerGroup).toBe('2');
    expect(
      (
        await admin(['scopes', 'update', 'shop', '--storefront-url', 'https://shop.example.com/', '--json'], {
          fake,
        })
      ).json.config.storefront.url,
    ).toBe('https://shop.example.com');
    const file = join(dir, 'scope.json');
    writeFileSync(
      file,
      JSON.stringify({ name: 'file_scope', api: 'optimizer', tenantId: 'lb-tenant-01', viewId: 'v1' }),
    );
    expect((await admin(['scopes', 'create', '--file', file, '--json'])).json.config.api).toBe('optimizer');

    expect(
      (await admin(['workspaces', 'set-scopes', 'team', '--scopes', 'shop,file_scope', '--json'])).json
        .scopes,
    ).toEqual(['file_scope', 'shop']);
    const ws = await admin([
      'workspaces',
      'update',
      'team',
      '--call-budget',
      '8',
      '--tools',
      'whoami,search_products',
      '--json',
    ]);
    expect(ws.json).toMatchObject({ callBudget: 8, tools: ['whoami', 'search_products'] });
    const grant = await admin([
      'grants',
      'create',
      '--workspace',
      'team',
      '--user',
      'bo@example.com',
      '--scopes',
      'shop',
      '--call-budget',
      '5',
      '--json',
    ]);
    expect(grant.json).toMatchObject({ scopes: ['shop'], callBudget: 5 });
    expect(
      (await admin(['grants', 'update', grant.json.id, '--reset', 'scopes', '--json'])).json.scopes,
    ).toBeNull();
    expect((await admin(['grants', 'list', '--workspace', 'team', '--json'])).json.items).toHaveLength(2);
    expect((await admin(['grants', 'delete', grant.json.id])).code).toBe(0);

    const audit = await admin(['audit', 'list', '--action', 'admin', '--limit', '3', '--json']);
    expect(audit.json.items).toHaveLength(3);
    expect(audit.json.nextBeforeId).toBeTypeOf('number');
    expect((await admin(['users', 'disable', 'bo@example.com', '--json'])).json.disabled).toBe(true);
    expect((await admin(['users', 'delete', 'bo@example.com'])).code).toBe(0);
    expect((await admin(['users', 'list', '--json'])).json.items).toHaveLength(1);
  });

  it('creates tokens of a scope, refuses an admin token for a member, and lists the scope', async () => {
    await admin(['users', 'create', '--name', 'Bo', '--email', 'bo@example.com']);
    const refused = await admin(['tokens', 'create', 'bo@example.com', '--name', 'x', '--scope', 'admin']);
    expect(refused.code).toBe(1);
    expect(refused.err).toMatch(/only be created for an owner or admin/);
    expect((await admin(['tokens', 'create', 'me', '--name', 'x', '--scope', 'root'])).code).toBe(2);
    const adminTok = await admin(['tokens', 'create', 'me', '--name', 'cli', '--scope', 'admin', '--json']);
    expect(adminTok.json.scope).toBe('admin');
    const def = await admin(['tokens', 'create', 'me', '--name', 'agent', '--json']);
    expect(def.json.scope).toBe('mcp');
    const table = await admin(['tokens', 'list', 'me']);
    expect(table.out).toMatch(/SCOPE/);
    expect(table.out).toMatch(/cli\s+admin/);
  });

  it('turns API refusals into exit code 1 with our code, and bad usage into 2', async () => {
    const last = await admin(['users', 'delete', 'me']);
    expect(last.code).toBe(1);
    expect(last.err).toMatch(/LB_ADMIN_CONFLICT/);
    const json = await admin(['users', 'update', 'nobody@example.com', '--json']);
    expect(json.code).toBe(1);
    expect(JSON.parse(json.err).error.code).toBe('LB_NOT_FOUND');
    expect((await admin(['users', 'create'])).code).toBe(2);
    expect((await admin(['nonsense', 'verb'])).code).toBe(2);
    expect((await admin(['users', 'list', '--call-budget', '3'])).code).toBe(2);
    expect((await admin(['workspaces', 'update', 'team'])).code).toBe(2);
  });

  it('needs --as when there are several owners, and purges old audit rows', async () => {
    await admin(['users', 'create', '--name', 'Two', '--email', 'two@example.com', '--role', 'owner']);
    const ambiguous = await admin(['users', 'list']);
    expect(ambiguous.code).toBe(1);
    expect(ambiguous.err).toMatch(/--as/);
    expect((await admin(['users', 'list', '--as', 'two@example.com'])).code).toBe(0);
    expect((await admin(['users', 'list', '--as', 'nobody@example.com'])).code).toBe(1);
    const purged = await admin([
      'audit',
      'purge',
      '--older-than-days',
      '1',
      '--as',
      'two@example.com',
      '--json',
    ]);
    expect(purged.json.purged).toBe(0);
    const local = await openLocal(env, () => undefined);
    await local.storage.appendAudit({
      at: 1,
      requestId: 'old',
      userId: null,
      tokenId: null,
      workspaceId: null,
      scopes: [],
      action: 'tool',
      name: 'whoami',
      target: null,
      argNames: [],
      upstreamRequests: 1,
      durationMs: 1,
      outcome: 'ok',
      keyFingerprint: null,
    });
    await local.close();
    const again = await admin([
      'audit',
      'purge',
      '--older-than-days',
      '30',
      '--as',
      'two@example.com',
      '--json',
    ]);
    expect(again.json.purged).toBe(1);
    // The purge is recorded, in the batch of the delete: its row survives it.
    const check = await openLocal(env, () => undefined);
    expect((await check.storage.queryAudit({})).filter((a) => a.name === 'audit.purge')).toHaveLength(2);
    await check.close();
    expect((await admin(['audit', 'purge', '--as', 'two@example.com'])).code).toBe(2);
  });
});

describe('secrets never come from arguments', () => {
  it.each([
    ['--key', 'abc12345678'],
    ['--key=abc12345678'],
    ['--api-key', 'abc12345678'],
    ['--token', 'lbt_x'],
    ['--password', 'x'],
    ['--secret=x'],
    ['--admin-token', 'x'],
  ])('refuses %s and points to stdin', async (...args) => {
    const r = await admin(['credentials', 'create', '--name', 'a', ...args]);
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/--key-stdin/);
    expect(r.err).not.toContain('abc12345678');
    expect(r.out).toBe('');
  });

  it('refuses a key that is empty, has spaces, or has no terminal to prompt on', async () => {
    await admin(['init']);
    expect((await admin(['credentials', 'create', '--name', 'a', '--key-stdin'], { stdin: '\n' })).code).toBe(
      2,
    );
    expect(
      (await admin(['credentials', 'create', '--name', 'a', '--key-stdin'], { stdin: 'two words here' }))
        .code,
    ).toBe(2);
    const noTty = await admin(['credentials', 'create', '--name', 'a']);
    expect(noTty.code).toBe(2);
    expect(noTty.err).toMatch(/--key-stdin/);
  });

  it('is wired into main and shows in the usage', async () => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await main(['admin', 'credentials', 'create', '--name', 'a', '--key', 'abc12345678'], {
      env,
      out: (t) => out.push(t),
      err: (t) => err.push(t),
    });
    expect(code).toBe(2);
    const help: string[] = [];
    await main(['help'], { env, out: (t) => help.push(t), err: () => undefined });
    expect(help.join('\n')).toMatch(/admin <resource> <verb>/);
    expect(help.join('\n')).toMatch(/rotate-keys/);
  });
});

describe('remote target', () => {
  it('calls the REST API with the admin token from the environment only', async () => {
    await admin(['init']);
    const local = await openLocal(env, () => undefined);
    const operator = await localOperator(local.storage, undefined);
    const inner = localApp({ local, operator, tools: CORE_TOOLS, logger: silentLogger });
    const issued = await generateToken();
    const seen: string[] = [];
    const server = new Hono();
    server.all('/api/admin/v1/*', async (c) => {
      seen.push(c.req.header('authorization') ?? '');
      if (c.req.header('authorization') !== `Bearer ${issued.token}`)
        return c.json(
          { error: { code: 'LB_ADMIN_UNAUTHENTICATED', message: 'A device token is required.' } },
          401,
        );
      const url = new URL(c.req.url);
      const forwarded = new Request(
        `http://local.invalid${url.pathname.replace('/api', '')}${url.search}`,
        c.req.raw,
      );
      return inner.fetch(forwarded);
    });
    const remoteFetch = ((url: string | URL, init?: RequestInit) =>
      Promise.resolve(server.fetch(new Request(url, init)))) as typeof fetch;
    const base = { remoteFetch };

    const missing = await admin(['users', 'list', '--server', 'https://team.example.com/api'], {
      ...base,
      env: {},
    });
    expect(missing.code).toBe(2);
    expect(missing.err).toMatch(/LB_ADMIN_TOKEN/);

    const denied = await admin(['users', 'list', '--server', 'https://team.example.com/api', '--json'], {
      ...base,
      env: { LB_ADMIN_TOKEN: 'lbt_wrong' },
    });
    expect(denied.code).toBe(1);
    expect(JSON.parse(denied.err).error.code).toBe('LB_ADMIN_UNAUTHENTICATED');

    const ok = await admin(['users', 'list', '--server', 'https://team.example.com/api', '--json'], {
      ...base,
      env: { LB_ADMIN_TOKEN: issued.token },
    });
    expect(ok.code).toBe(0);
    expect(ok.json.items).toHaveLength(1);
    expect(seen.at(-1)).toBe(`Bearer ${issued.token}`);

    const created = await admin(
      ['workspaces', 'create', '--name', 'remote_ws', '--server', 'https://team.example.com/api', '--json'],
      { ...base, env: { LB_ADMIN_TOKEN: issued.token } },
    );
    expect(created.json.name).toBe('remote_ws');

    expect(
      (
        await admin(['users', 'list', '--server', 'http://team.example.com', '--json'], {
          ...base,
          env: { LB_ADMIN_TOKEN: issued.token },
        })
      ).code,
    ).toBe(1);
    expect(
      (
        await admin(['users', 'list', '--server', 'https://team.example.com', '--as', 'x'], {
          ...base,
          env: { LB_ADMIN_TOKEN: 'x' },
        })
      ).code,
    ).toBe(2);
    expect(
      (
        await admin(
          ['audit', 'purge', '--older-than-days', '1', '--server', 'https://team.example.com/api'],
          { ...base, env: { LB_ADMIN_TOKEN: issued.token } },
        )
      ).code,
    ).toBe(2);
    expect((await admin(['init', '--server', 'https://team.example.com'])).code).toBe(2);
    await local.close();
  });

  it('does not follow a redirect with the token', async () => {
    const remoteFetch = (() =>
      Promise.resolve(
        new Response(null, { status: 302, headers: { location: 'https://evil.example/' } }),
      )) as typeof fetch;
    const r = await admin(['users', 'list', '--server', 'https://team.example.com'], {
      remoteFetch,
      env: { LB_ADMIN_TOKEN: 'lbt_x' },
    });
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/redirect/);
  });
});

describe('rotate-keys', () => {
  it('re-seals stored keys under the first master key and reports counts', async () => {
    await admin(['init']);
    await admin(['credentials', 'create', '--name', 'main', '--key-stdin'], { stdin: FAKE_API_KEY });

    const newKey = Buffer.alloc(32, 9).toString('base64');
    const rotatedFile = join(dir, 'rotated.key');
    writeFileSync(rotatedFile, `${newKey}\n${MASTER_KEY}\n`);
    chmodSync(rotatedFile, 0o600);
    const out: string[] = [];
    const run = async (file: string, extra: string[] = []) =>
      rotateKeysCommand(['--json', ...extra], {
        env: { ...env, LB_MASTER_KEY_FILE: file },
        out: (t) => out.push(t),
        err: () => undefined,
      });
    expect(await run(rotatedFile, ['--batch-size', '1'])).toBe(0);
    expect(JSON.parse(out.at(-1) as string)).toMatchObject({
      checked: 1,
      resealed: 1,
      conflicts: 0,
      failed: 0,
      remaining: 0,
    });
    expect(await run(rotatedFile)).toBe(0);
    expect(JSON.parse(out.at(-1) as string)).toMatchObject({ resealed: 0, skipped: 1, remaining: 0 });

    // the old key alone can no longer open it; the new key alone can
    const onlyNew = join(dir, 'new.key');
    writeFileSync(onlyNew, newKey);
    chmodSync(onlyNew, 0o600);
    const local = await openLocal({ ...env, LB_MASTER_KEY_FILE: onlyNew }, () => undefined);
    const cred = (await local.storage.listCredentials())[0];
    const sealed = (await local.storage.listSealedPage(null, 1))[0]?.sealed ?? '';
    expect((await open(local.ring, 'storefront-key', cred?.id ?? '', sealed)).reveal()).toBe(FAKE_API_KEY);
    // One audit row for the one batch of re-seals (the second run re-sealed nothing, so wrote none).
    expect((await local.storage.queryAudit({})).filter((a) => a.name === 'keys.rotate')).toHaveLength(1);
    await local.close();
    const oldOnly = await KeyRing.fromText(MASTER_KEY);
    await expect(open(oldOnly, 'storefront-key', cred?.id ?? '', sealed)).rejects.toThrow();

    // The operator is told to restart servers before dropping the old key.
    const human: string[] = [];
    expect(
      await rotateKeysCommand([], {
        env: { ...env, LB_MASTER_KEY_FILE: rotatedFile },
        out: (t) => human.push(t),
        err: () => undefined,
      }),
    ).toBe(0);
    expect(human.join('\n')).toMatch(/restart every running server with the new key first/);

    // Keys that no configured master key opens: nothing is claimed, the exit code says so.
    const stranger = join(dir, 'stranger.key');
    writeFileSync(stranger, `${Buffer.alloc(32, 3).toString('base64')}\n`);
    chmodSync(stranger, 0o600);
    const lost: string[] = [];
    expect(
      await rotateKeysCommand([], {
        env: { ...env, LB_MASTER_KEY_FILE: stranger },
        out: (t) => lost.push(t),
        err: () => undefined,
      }),
    ).toBe(1);
    expect(lost.join('\n')).toMatch(/still not sealed under the first master key.*Keep the old key/s);
    expect(lost.join('\n')).not.toMatch(/restart every running server/);

    const bad = await rotateKeysCommand(['--server', 'https://x.example.com'], {
      env,
      out: () => undefined,
      err: () => undefined,
    });
    expect(bad).toBe(2);
  });
});

describe('admin writes switches (ADR-0021)', () => {
  it('sets the write policy and allows writes with their own flags, and refuses other values', async () => {
    await admin(['init', '--workspace', 'team', '--json']);
    const fake = new FakeLiveSearch();
    await admin(['credentials', 'create', '--name', 'k', '--key-stdin', '--json'], {
      stdin: FAKE_API_KEY,
      fake,
    });
    const made = await admin(
      ['scopes', 'create', '--name', 'shop', ...SCOPE_FLAGS, '--credential', 'k', '--json'],
      { fake },
    );
    expect(made.code, made.err).toBe(0);
    const set = await admin(['workspaces', 'update', 'team', '--write-policy', 'second-person', '--json']);
    expect(set.code, set.err).toBe(0);
    expect(set.json.writePolicy).toBe('second-person');
    expect((await admin(['workspaces', 'update', 'team', '--write-policy', 'anyone'])).code).not.toBe(0);
    // A scope without an admin credential cannot allow writes.
    expect((await admin(['scopes', 'update', 'shop', '--admin-writes', 'on'])).code).not.toBe(0);
    expect((await admin(['scopes', 'update', 'shop', '--admin-writes', 'maybe'])).code).toBe(2);
    const off = await admin(['scopes', 'update', 'shop', '--admin-writes', 'off', '--json']);
    expect(off.code, off.err).toBe(0);
    expect(off.json.adminWrites).toBe(false);
  });
});
