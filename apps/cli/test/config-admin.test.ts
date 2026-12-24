// SPDX-License-Identifier: Apache-2.0
// The admin credential in stdio configuration (ADR-0020): env and file forms, the private key as a file only, PKCS#1
// refusal, partial settings, the permission warning, and the start-time WebCrypto check.
import { generateKeyPairSync } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ConfigError, type KeyFileReader, loadConfig, readKeyFile, verifyAdminKeys } from '../src/config.ts';
import { contextFactory, selectTools } from '../src/stdio.ts';

const D = '-'.repeat(5);
let pem = '';
const ADMIN_KEY = 'lb-admin-api-key-0001';
const BASE = { LB_ENVIRONMENT_ID: 'lb-test-0000-env', LB_API_KEY: 'lb-test-public-api-key-0001' };

beforeAll(async () => {
  const pair = (await crypto.subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256',
    },
    true,
    ['sign', 'verify'],
  )) as unknown as { privateKey: never };
  const der = new Uint8Array((await crypto.subtle.exportKey('pkcs8', pair.privateKey)) as ArrayBuffer);
  const b64 = btoa(String.fromCharCode(...der));
  pem = `${D}BEGIN PRIVATE KEY${D}\n${(b64.match(/.{1,64}/g) ?? []).join('\n')}\n${D}END PRIVATE KEY${D}\n`;
});

const reader =
  (text: () => string, mode = 0o100600): KeyFileReader =>
  () => ({ text: text(), mode });
const run = (env: Record<string, string>, readKey: KeyFileReader, warnings: string[] = []) =>
  loadConfig({ ...BASE, ...env }, undefined, { readKey, warn: (m) => warnings.push(m), platform: 'linux' });

function scopeAdmin(config: ReturnType<typeof loadConfig>) {
  if (config.kind !== 'ready') throw new Error('not ready');
  const s = config.scopes[0];
  return s && s.api !== 'optimizer' ? s.admin : undefined;
}

describe('admin settings from the environment', () => {
  it('builds the credential, defaulting the gateway to production', () => {
    const admin = scopeAdmin(
      run(
        { LB_ADMIN_API_KEY: ADMIN_KEY, LB_ADMIN_PRIVATE_KEY_FILE: '/k.pem' },
        reader(() => pem),
      ),
    );
    expect(admin?.gateway).toBe('production');
    expect(admin?.apiKey.reveal()).toBe(ADMIN_KEY);
    expect(admin?.privateKey.reveal()).toBe(pem);
    expect(String(admin?.privateKey)).not.toContain('PRIVATE');
    const sandbox = scopeAdmin(
      run(
        { LB_ADMIN_API_KEY: ADMIN_KEY, LB_ADMIN_PRIVATE_KEY_FILE: '/k.pem', LB_ADMIN_GATEWAY: 'sandbox' },
        reader(() => pem),
      ),
    );
    expect(sandbox?.gateway).toBe('sandbox');
  });

  it('no admin settings: no credential, and an unknown gateway is an error', () => {
    expect(
      scopeAdmin(
        run(
          {},
          reader(() => pem),
        ),
      ),
    ).toBeUndefined();
    expect(() =>
      run(
        { LB_ADMIN_API_KEY: ADMIN_KEY, LB_ADMIN_PRIVATE_KEY_FILE: '/k.pem', LB_ADMIN_GATEWAY: 'beta' },
        reader(() => pem),
      ),
    ).toThrow(/LB_ADMIN_GATEWAY/);
  });

  it('partial settings are a configuration error naming the missing one', () => {
    expect(() =>
      run(
        { LB_ADMIN_API_KEY: ADMIN_KEY },
        reader(() => pem),
      ),
    ).toThrow(/LB_ADMIN_PRIVATE_KEY_FILE/);
    expect(() =>
      run(
        { LB_ADMIN_PRIVATE_KEY_FILE: '/k.pem' },
        reader(() => pem),
      ),
    ).toThrow(/but LB_ADMIN_API_KEY is not/);
    expect(() =>
      run(
        { LB_ADMIN_GATEWAY: 'sandbox' },
        reader(() => pem),
      ),
    ).toThrow(ConfigError);
  });

  it('refuses a PKCS#1 key with the conversion command, without echoing the file', () => {
    const pkcs1 = `${D}BEGIN RSA PRIVATE KEY${D}\nSECRETBODY\n${D}END RSA PRIVATE KEY${D}\n`;
    let message = '';
    try {
      run(
        { LB_ADMIN_API_KEY: ADMIN_KEY, LB_ADMIN_PRIVATE_KEY_FILE: '/k.pem' },
        reader(() => pkcs1),
      );
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(/openssl pkcs8 -topk8 -nocrypt/);
    expect(message).not.toContain('SECRETBODY');
    expect(() =>
      run(
        { LB_ADMIN_API_KEY: ADMIN_KEY, LB_ADMIN_PRIVATE_KEY_FILE: '/k.pem' },
        reader(() => 'hello'),
      ),
    ).toThrow(/PEM/);
  });

  it('warns on stderr when group or others can read the key file, never with the key in the message', () => {
    const warnings: string[] = [];
    run(
      { LB_ADMIN_API_KEY: ADMIN_KEY, LB_ADMIN_PRIVATE_KEY_FILE: '/k.pem' },
      reader(() => pem, 0o100644),
      warnings,
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/chmod 600/);
    expect(warnings[0]).not.toContain(ADMIN_KEY);
    const quiet: string[] = [];
    run(
      { LB_ADMIN_API_KEY: ADMIN_KEY, LB_ADMIN_PRIVATE_KEY_FILE: '/k.pem' },
      reader(() => pem, 0o100600),
      quiet,
    );
    expect(quiet).toEqual([]);
  });

  it('refuses an admin API key equal to the storefront key, without echoing it', () => {
    const storefrontKey = BASE.LB_API_KEY;
    let message = '';
    try {
      run(
        { LB_ADMIN_API_KEY: storefrontKey, LB_ADMIN_PRIVATE_KEY_FILE: '/k.pem' },
        reader(() => pem),
      );
    } catch (e) {
      expect(e).toBeInstanceOf(ConfigError);
      message = (e as Error).message;
    }
    expect(message).toMatch(/admin API key is the same as the storefront API key/);
    expect(message).not.toContain(storefrontKey);
    // Padding around the value does not make it a different key.
    expect(() =>
      run(
        { LB_ADMIN_API_KEY: ` ${storefrontKey} `, LB_ADMIN_PRIVATE_KEY_FILE: '/k.pem' },
        reader(() => pem),
      ),
    ).toThrow(/same as the storefront/);
  });

  it('does not apply to an optimizer scope', () => {
    expect(() =>
      loadConfig(
        {
          LB_API: 'optimizer',
          LB_OPTIMIZER_TENANT_ID: 'lb-tenant-01',
          LB_OPTIMIZER_VIEW_ID: 'lb-view-all',
          LB_ADMIN_API_KEY: ADMIN_KEY,
        },
        undefined,
        { readKey: reader(() => pem), warn: () => undefined },
      ),
    ).toThrow(/LB_ADMIN_API_KEY/);
  });

  it('the group is offered only with a credential', () => {
    const without = loadConfig({ ...BASE, LB_GROUPS: 'core,admin' });
    const withKey = run(
      { LB_GROUPS: 'core,admin', LB_ADMIN_API_KEY: ADMIN_KEY, LB_ADMIN_PRIVATE_KEY_FILE: '/k.pem' },
      reader(() => pem),
    );
    if (without.kind !== 'ready' || withKey.kind !== 'ready') throw new Error('not ready');
    expect(without.groups).toContain('admin');
    expect(selectTools(without).every((t) => t.group !== 'admin')).toBe(true);
    expect(selectTools(withKey).length).toBeGreaterThanOrEqual(selectTools(without).length);
    const ctx = contextFactory(withKey, {
      fetch: async () => new Response(null),
      logger: undefined as never,
    })();
    expect(ctx.scopes.hasAdmin()).toBe(true);
    expect(ctx.services.adminTokens).toBeDefined();
  });
});

describe('admin settings from the configuration file', () => {
  const file = (extra: string) =>
    `scopes:\n  main:\n    environmentId: lb-test-0000-env\n    apiKey: \${LB_API_KEY}\n${extra}`;
  const load = (text: string, env: Record<string, string> = {}, warnings: string[] = []) =>
    loadConfig({ ...BASE, LB_CONFIG: '/c.yaml', ...env }, () => text, {
      readKey: reader(() => pem),
      warn: (m) => warnings.push(m),
      platform: 'linux',
    });

  it('reads apiKey as an environment reference and the key as a file path', () => {
    const c = load(
      file(
        // biome-ignore lint/suspicious/noTemplateCurlyInString: a YAML environment reference.
        '    admin:\n      apiKey: ${LB_ADMIN_API_KEY}\n      privateKeyFile: /k.pem\n      gateway: sandbox\n',
      ),
      { LB_ADMIN_API_KEY: ADMIN_KEY },
    );
    expect(scopeAdmin(c)?.gateway).toBe('sandbox');
    expect(scopeAdmin(c)?.apiKey.reveal()).toBe(ADMIN_KEY);
  });

  it('refuses an admin API key equal to the storefront key in a file scope too', () => {
    expect(() =>
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a YAML environment reference.
      load(file('    admin:\n      apiKey: ${LB_API_KEY}\n      privateKeyFile: /k.pem\n')),
    ).toThrow(/same as the storefront/);
  });

  it('refuses a literal key, a private key value and partial settings', () => {
    expect(() =>
      load(file('    admin:\n      apiKey: literal-key-12345\n      privateKeyFile: /k.pem\n')),
    ).toThrow(/environment reference/);
    expect(() =>
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a YAML environment reference.
      load(file('    admin:\n      apiKey: ${LB_ADMIN_API_KEY}\n      privateKey: abc\n'), {
        LB_ADMIN_API_KEY: ADMIN_KEY,
      }),
    ).toThrow(/privateKeyFile/);
    expect(() =>
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a YAML environment reference.
      load(file('    admin:\n      apiKey: ${LB_ADMIN_API_KEY}\n'), { LB_ADMIN_API_KEY: ADMIN_KEY }),
    ).toThrow(/privateKeyFile is not/);
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a YAML environment reference.
    expect(() => load(file('    admin:\n      apiKey: ${NOPE}\n      privateKeyFile: /k.pem\n'))).toThrow(
      /NOPE/,
    );
  });

  it('refuses admin on an optimizer scope and env admin settings alongside LB_CONFIG', () => {
    expect(() =>
      load(
        // biome-ignore lint/suspicious/noTemplateCurlyInString: a YAML environment reference.
        'scopes:\n  v:\n    api: optimizer\n    tenantId: lb-tenant-01\n    viewId: lb-view-all\n    admin:\n      apiKey: ${LB_ADMIN_API_KEY}\n      privateKeyFile: /k.pem\n',
        { LB_ADMIN_API_KEY: ADMIN_KEY },
      ),
    ).toThrow(/admin/);
    expect(() => load(file(''), { LB_ADMIN_PRIVATE_KEY_FILE: '/k.pem' })).toThrow(
      /do(es)? not apply with LB_CONFIG/,
    );
  });
});

describe('the key file and the start check', () => {
  let dir = '';
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'lb-admin-key-'));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('reads a real file with one open and reports its mode; refuses a directory', () => {
    const path = join(dir, 'k.pem');
    writeFileSync(path, pem);
    chmodSync(path, 0o644);
    const f = readKeyFile(path);
    expect(f.text).toBe(pem);
    expect(() => readKeyFile(dir)).toThrow();
    expect(() =>
      loadConfig({
        ...BASE,
        LB_ADMIN_API_KEY: ADMIN_KEY,
        LB_ADMIN_PRIVATE_KEY_FILE: join(dir, 'missing.pem'),
      }),
    ).toThrow(/cannot be read/);
    // POSIX file modes only: on Windows chmod does not change what fstat reports, and the bridge skips the check there.
    if (process.platform === 'win32') return;
    expect(f.mode & 0o077).not.toBe(0);
    const warnings: string[] = [];
    loadConfig({ ...BASE, LB_ADMIN_API_KEY: ADMIN_KEY, LB_ADMIN_PRIVATE_KEY_FILE: path }, undefined, {
      warn: (m) => warnings.push(m),
      platform: 'linux',
    });
    expect(warnings).toHaveLength(1);
    chmodSync(path, 0o600);
    loadConfig({ ...BASE, LB_ADMIN_API_KEY: ADMIN_KEY, LB_ADMIN_PRIVATE_KEY_FILE: path }, undefined, {
      warn: (m) => warnings.push(m),
      platform: 'linux',
    });
    expect(warnings).toHaveLength(1);
  });

  it('verifyAdminKeys accepts an RSA key and refuses a PKCS#8 block WebCrypto cannot import', async () => {
    const good = run(
      { LB_ADMIN_API_KEY: ADMIN_KEY, LB_ADMIN_PRIVATE_KEY_FILE: '/k.pem' },
      reader(() => pem),
    );
    await expect(verifyAdminKeys(good)).resolves.toBeUndefined();
    const junk = `${D}BEGIN PRIVATE KEY${D}\n${btoa('not a real key at all')}\n${D}END PRIVATE KEY${D}\n`;
    const bad = run(
      { LB_ADMIN_API_KEY: ADMIN_KEY, LB_ADMIN_PRIVATE_KEY_FILE: '/k.pem' },
      reader(() => junk),
    );
    await expect(verifyAdminKeys(bad)).rejects.toThrow(/Scope "default".*RS256/);
    await expect(verifyAdminKeys(loadConfig({}))).resolves.toBeUndefined();
    const small = generateKeyPairSync('rsa', { modulusLength: 1024 }).privateKey.export({
      type: 'pkcs8',
      format: 'pem',
    }) as string;
    const weak = run(
      { LB_ADMIN_API_KEY: ADMIN_KEY, LB_ADMIN_PRIVATE_KEY_FILE: '/k.pem' },
      reader(() => small),
    );
    await expect(verifyAdminKeys(weak)).rejects.toThrow(/Scope "default".*fewer than 2048 bits/);
  });
});
