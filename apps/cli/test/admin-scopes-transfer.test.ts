// SPDX-License-Identifier: Apache-2.0
// `admin scopes export` / `admin scopes import` (P9-06): no keys without a passphrase, keys only encrypted, YAML with
// references, and an import that writes everything or nothing.

import { generateKeyPairSync } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { KeyRing, open, openAdminKeyPair } from '@livesearch-bridge/auth';
import { createSqlStorage, type Storage } from '@livesearch-bridge/storage';
import { openSqlite } from '@livesearch-bridge/storage-sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { adminCommand } from '../src/admin/index.ts';
import { parseConfigFile } from '../src/config.ts';
import { removeDir, tempDir } from './admin/harness.ts';

const STORE_KEY = 'lb-test-storefront-key-0001';
const ADMIN_KEY = 'lb-test-admin-key-0001';
const PASSPHRASE = 'correct horse battery staple';
const PEM = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
}).privateKey;

let dir: string;
const masterKey = Buffer.alloc(32, 3).toString('base64');
beforeEach(() => {
  dir = tempDir();
});
afterEach(() => removeDir(dir));

const file = (name: string, content?: string): string => {
  const path = join(dir, name);
  if (content !== undefined) {
    writeFileSync(path, content);
    chmodSync(path, 0o600);
  }
  return path;
};

async function admin(db: string, argv: string[], env: Record<string, string> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await adminCommand(
    argv,
    {
      env: { LB_DB_PATH: join(dir, db), LB_MASTER_KEY: masterKey, ...env },
      out: (t) => out.push(t),
      err: (t) => err.push(t),
    },
    { secrets: { readStdin: async () => '', prompt: () => undefined } },
  );
  return { code, out: out.join('\n'), err: err.join('\n') };
}

async function withStorage<T>(db: string, fn: (s: Storage) => Promise<T>): Promise<T> {
  const storage = createSqlStorage(openSqlite(join(dir, db)));
  try {
    return await fn(storage);
  } finally {
    await storage.close();
  }
}

const YAML = `
defaults:
  environmentId: lb-test-0000-env
  websiteCode: base
  storeCode: main_website_store
  storeViewCode: default
scopes:
  north:
    apiKey: \${NORTH_KEY}
    admin:
      apiKey: \${NORTH_ADMIN_KEY}
      privateKeyFile: PEMFILE
      writes: true
  south:
    apiKey: \${NORTH_KEY}
    storefrontUrl: https://shop.example.com
`;
const yamlEnv = { NORTH_KEY: STORE_KEY, NORTH_ADMIN_KEY: ADMIN_KEY };

/** A database with an owner and the two scopes of `YAML`, admin pair attached. */
async function seeded(db = 'a.db', ...flags: string[]) {
  expect((await admin(db, ['init', '--name', 'Ada'])).code).toBe(0);
  const pem = file('north.pem', PEM);
  const yaml = file('stdio.yaml', YAML.replace('PEMFILE', pem));
  const r = await admin(db, ['scopes', 'import', '--in', yaml, ...flags], yamlEnv);
  expect(r.code, r.err).toBe(0);
  return { yaml, r };
}

const openedKeys = (db: string) =>
  withStorage(db, async (s) => {
    const ring = await KeyRing.fromText(masterKey);
    const out: Record<string, string> = {};
    for (const c of await s.listCredentials()) {
      out[c.name] =
        c.kind === 'admin-key-pair'
          ? (await openAdminKeyPair(ring, c.id, c.sealed)).apiKey.reveal()
          : (await open(ring, 'storefront-key', c.id, c.sealed)).reveal();
    }
    return out;
  });

describe('import from a YAML configuration', () => {
  it('stores one credential per key and leaves the admin pair and writes off unless asked', async () => {
    const { r } = await seeded();
    expect(r.out).toContain('privileged');
    expect(r.out).toContain('stored sealed');
    expect(r.out + r.err).not.toContain(STORE_KEY);
    expect(await openedKeys('a.db')).toEqual({ north: STORE_KEY });
    await withStorage('a.db', async (s) => {
      const scopes = await s.listScopes();
      expect(scopes.map((x) => [x.name, x.adminCredentialId, x.adminWrites])).toEqual([
        ['north', null, false],
        ['south', null, false],
      ]);
    });
  });

  it('attaches the admin pair only with --with-admin-keys, and still allows no writes', async () => {
    await seeded('a.db', '--with-admin-keys');
    expect(await openedKeys('a.db')).toEqual({ north: STORE_KEY, 'north-admin': ADMIN_KEY });
    await withStorage('a.db', async (s) => {
      const [north] = await s.listScopes();
      expect(north?.adminCredentialId).not.toBeNull();
      expect(north?.adminWrites).toBe(false);
      expect((await s.queryAudit({ action: 'admin', limit: 50 })).map((a) => a.name)).toContain(
        'config.import',
      );
    });
  });

  it('writes nothing when one scope is wrong, a variable is unset or a key is literal', async () => {
    expect((await admin('a.db', ['init', '--name', 'Ada'])).code).toBe(0);
    for (const [name, text, env] of [
      ['unset.yaml', 'scopes:\n  a:\n    environmentId: x-env\n    apiKey: ${NOPE}\n', {}],
      ['literal.yaml', `scopes:\n  a:\n    environmentId: x-env\n    apiKey: ${STORE_KEY}\n`, {}],
    ] as const) {
      const r = await admin('a.db', ['scopes', 'import', '--in', file(name, text)], env);
      expect(r.code).toBe(1);
      expect(r.err).not.toContain(STORE_KEY);
    }
    const doc = {
      format: 'livesearch-bridge-scopes',
      version: 1,
      scopes: [
        { name: 'good', config: { api: 'search', environmentId: 'lb-test-0000-env' }, credential: 'k' },
        { name: 'bad', config: { api: 'search', environmentId: 'lb-test-0000-env' }, credential: 'absent' },
      ],
      credentials: [{ name: 'k', kind: 'storefront-key', key: STORE_KEY }],
    };
    const r = await admin('a.db', ['scopes', 'import', '--in', file('bad.json', JSON.stringify(doc))]);
    expect(r.code).toBe(1);
    await withStorage('a.db', async (s) => {
      expect(await s.listScopes()).toEqual([]);
      expect(await s.listCredentials()).toEqual([]);
    });
  });

  it('refuses a name that exists unless --replace, which turns writes off when the target changes', async () => {
    const { yaml } = await seeded('a.db', '--with-admin-keys');
    await withStorage('a.db', (s) => s.schemaVersion());
    const [north] = await withStorage('a.db', (s) => s.listScopes());
    const audit = {
      audit: {
        at: Date.now(),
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
    await withStorage('a.db', (s) =>
      s.updateScope(north?.id ?? '', { adminWrites: true }, Date.now(), audit),
    );

    const again = await admin('a.db', ['scopes', 'import', '--in', yaml], yamlEnv);
    expect(again.code).toBe(1);
    expect(again.err).toContain('LB_ADMIN_CONFLICT');
    expect(again.err).toContain('"north"');

    const changed = file('changed.yaml', readFileSync(yaml, 'utf8').replace('lb-test-0000-env', 'other-env'));
    const r = await admin('a.db', ['scopes', 'import', '--in', changed, '--replace'], yamlEnv);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain('Writes turned off');
    expect(r.out).toContain('detached');
    const after = await withStorage('a.db', (s) => s.listScopes());
    expect(after[0]).toMatchObject({ id: north?.id, adminCredentialId: null, adminWrites: false });
    expect(after[0]?.config).toContain('other-env');
  });
});

describe('export', () => {
  it('carries no key without a passphrase, and names what to supply', async () => {
    await seeded('a.db', '--with-admin-keys');
    const out = file('plain.json');
    const r = await admin('a.db', ['scopes', 'export', '--out', out]);
    expect(r.code, r.err).toBe(0);
    const text = readFileSync(out, 'utf8');
    expect(text).not.toContain(STORE_KEY);
    expect(text).not.toContain(ADMIN_KEY);
    expect(text).not.toContain('PRIVATE KEY');
    expect(r.out).toContain('Supply these credentials');
    if (process.platform !== 'win32') expect(statSync(out).mode & 0o777).toBe(0o600);
    // Never silently overwritten.
    expect((await admin('a.db', ['scopes', 'export', '--out', out])).code).toBe(2);

    // On the other side the credential must exist first; then it is used as it is.
    expect((await admin('b.db', ['init', '--name', 'Bo'])).code).toBe(0);
    const missing = await admin('b.db', ['scopes', 'import', '--in', out]);
    expect(missing.code).toBe(1);
    expect(missing.err).toContain('no key for credential "north"');
    await withStorage('b.db', async (s) => expect(await s.listScopes()).toEqual([]));
  });

  it('writes YAML with references that the stdio loader reads back', async () => {
    await seeded('a.db');
    const out = file('out.yaml');
    const r = await admin('a.db', ['scopes', 'export', '--out', out, '--format', 'yaml']);
    expect(r.code, r.err).toBe(0);
    const text = readFileSync(out, 'utf8');
    expect(text).not.toContain(STORE_KEY);
    expect(text).toContain('${LIVESEARCH_KEY_NORTH}');
    const parsed = parseConfigFile(text, { LIVESEARCH_KEY_NORTH: STORE_KEY });
    expect(parsed.scopes.map((s) => s.name)).toEqual(['north', 'south']);
    expect(parsed.defaultScope).toBe('north');
    expect(parsed.scopes[1]).toMatchObject({ storefront: { url: 'https://shop.example.com' } });
  });

  it('puts keys only in a bundle encrypted with the passphrase, and moves them', async () => {
    await seeded('a.db', '--with-admin-keys');
    const words = file('words.txt', `${PASSPHRASE}\n`);
    const out = file('bundle.json');
    const r = await admin('a.db', [
      'scopes',
      'export',
      '--out',
      out,
      '--with-admin-keys',
      '--passphrase-file',
      words,
    ]);
    expect(r.code, r.err).toBe(0);
    const text = readFileSync(out, 'utf8');
    for (const secret of [STORE_KEY, ADMIN_KEY, PASSPHRASE, 'north']) expect(text).not.toContain(secret);
    expect(JSON.parse(text)).toMatchObject({
      format: 'livesearch-bridge-transfer',
      version: 2,
      kdf: 'scrypt',
    });

    expect((await admin('b.db', ['init', '--name', 'Bo'])).code).toBe(0);
    const wrong = await admin('b.db', ['scopes', 'import', '--in', out, '--passphrase-env', 'WORDS'], {
      WORDS: 'not the passphrase at all',
    });
    expect(wrong.code).toBe(1);
    const ok = await admin(
      'b.db',
      ['scopes', 'import', '--in', out, '--passphrase-env', 'WORDS', '--with-admin-keys'],
      { WORDS: PASSPHRASE },
    );
    expect(ok.code, ok.err).toBe(0);
    expect(await openedKeys('b.db')).toEqual({ north: STORE_KEY, 'north-admin': ADMIN_KEY });
    // A plain file in place of the bundle is refused when a passphrase was given.
    const plainFile = file(
      'swapped.json',
      JSON.stringify({ format: 'livesearch-bridge-scopes', version: 1 }),
    );
    const swapped = await admin('b.db', ['scopes', 'import', '--in', plainFile, '--passphrase-file', words]);
    expect(swapped.code).toBe(2);
    expect(swapped.err).toContain('not encrypted');
    // `admin import` is for a whole database and refuses it.
    expect((await admin('c.db', ['import', '--local', '--bundle', out, '--key-file', words])).code).toBe(1);
  });

  it('refuses a short passphrase, a passphrase argument, keys in YAML and keys from a server', async () => {
    await seeded('a.db');
    const out = file('no.json');
    const short = await admin('a.db', ['scopes', 'export', '--out', out, '--passphrase-env', 'W'], {
      W: 'short',
    });
    expect(short.code).toBe(2);
    const argument = await admin('a.db', ['scopes', 'export', '--out', out, '--passphrase', PASSPHRASE]);
    expect(argument.code).toBe(2);
    expect(argument.err).not.toContain(PASSPHRASE);
    expect(
      (await admin('a.db', ['scopes', 'export', '--out', out, '--with-keys', '--format', 'yaml'])).code,
    ).toBe(2);
    const remote = await admin(
      'a.db',
      ['scopes', 'export', '--out', out, '--with-keys', '--server', 'https://bridge.example.com'],
      { LB_ADMIN_TOKEN: 'lbk_placeholder' },
    );
    expect(remote.code).toBe(2);
    expect(remote.err).toContain('never hands out keys');
    expect(existsSync(out)).toBe(false);
  });
});
