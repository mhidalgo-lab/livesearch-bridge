// SPDX-License-Identifier: Apache-2.0
// `POST /config/export` and `POST /config/import` (P9-06, ADR-0026): owner only, never a key out, all or nothing.
import { generateKeyPairSync } from 'node:crypto';
import { open, sealAdminKeyPair } from '@livesearch-bridge/auth';
import type { CredentialRow, ScopeRow } from '@livesearch-bridge/storage';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FAKE_API_KEY, type Harness, makeHarness } from './harness.ts';

let h: Harness;
let owner: string;
beforeEach(async () => {
  h = await makeHarness({ admin: true });
  await h.addUser('u1');
  owner = await h.addUser('boss', 'owner', 'admin');
  await h.addWorkspace('main', 'u1');
});
afterEach(() => h.close());

const post = async (token: string, path: string, body?: unknown) => {
  const res = await h.request(`/admin/v1${path}`, {
    method: 'POST',
    token,
    ...(body === undefined
      ? {}
      : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
  });
  const text = await res.text();
  return { status: res.status, text, body: JSON.parse(text) as never };
};
const NEW_KEY = 'lb-test-storefront-key-0002';
const scope = (name: string, credential: string) => ({
  name,
  config: { api: 'search', environmentId: 'lb-test-0000-env' },
  credential,
});
const doc = (scopes: unknown[], credentials: unknown[]) => ({
  format: 'livesearch-bridge-scopes',
  version: 1,
  scopes,
  credentials,
});

describe('config export and import', () => {
  it('are the owner’s, and the export never holds a key', async () => {
    const admin = await h.addUser('adm', 'admin', 'admin');
    expect((await post(admin, '/config/export', {})).status).toBe(403);
    const some = { document: doc([scope('x', 'cr_main')], [{ name: 'cr_main', kind: 'storefront-key' }]) };
    expect((await post(admin, '/config/import', some)).status).toBe(403);
    const r = await post(owner, '/config/export', {});
    expect(r.status).toBe(200);
    expect(r.text).not.toContain(FAKE_API_KEY);
    expect(r.body).toMatchObject({
      scopes: [{ name: 'scope-main', credential: 'cr_main' }],
      credentials: [{ name: 'cr_main', kind: 'storefront-key' }],
    });
    expect((await h.storage.queryAudit({ action: 'admin' })).map((a) => a.name)).toContain('config.export');
  });

  it('will not replace a key that a scope outside the document uses', async () => {
    const r = await post(owner, '/config/import', {
      replace: true,
      document: doc(
        [scope('second', 'cr_main')],
        [{ name: 'cr_main', kind: 'storefront-key', key: NEW_KEY }],
      ),
    });
    expect(r.status).toBe(409);
    expect(r.text).toContain('scope-main');
    expect(r.text).not.toContain(NEW_KEY);
    expect((await h.storage.listScopes()).map((s) => s.name)).toEqual(['scope-main']);
    const kept = await h.storage.getCredential('cr_main');
    expect((await open(h.ring, 'storefront-key', 'cr_main', kept?.sealed ?? '')).reveal()).toBe(FAKE_API_KEY);
  });

  it('uses a credential that is already here when the document carries no key', async () => {
    const r = await post(owner, '/config/import', {
      document: doc([scope('second', 'cr_main')], [{ name: 'cr_main', kind: 'storefront-key' }]),
    });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      scopes: { created: ['second'], replaced: [] },
      credentials: { created: [], replaced: [], reused: ['cr_main'] },
    });
  });

  it('refuses an invalid document without echoing it', async () => {
    const r = await post(owner, '/config/import', {
      document: doc(
        [scope('second', 'k')],
        [{ name: 'k', kind: 'storefront-key', key: 'has spaces secret' }],
      ),
    });
    expect(r.status).toBe(400);
    expect(r.text).not.toContain('has spaces secret');
  });

  it('refuses an admin key pair of fewer than 2048 bits and stores nothing', async () => {
    const privateKey = generateKeyPairSync('rsa', { modulusLength: 1024 }).privateKey.export({
      type: 'pkcs8',
      format: 'pem',
    }) as string;
    const before = await h.storage.listScopes();
    const r = await post(owner, '/config/import', {
      withAdminKeys: true,
      document: doc(
        [{ ...scope('second', 'k'), adminCredential: 'small' }],
        [
          { name: 'k', kind: 'storefront-key', key: 'lb-test-second-key-0001' },
          {
            name: 'small',
            kind: 'admin-key-pair',
            gateway: 'sandbox',
            apiKey: 'lb-test-admin-key-0002',
            privateKey,
          },
        ],
      ),
    });
    expect(r.status).toBe(400);
    expect(r.text).toMatch(/fewer than 2048 bits/);
    expect(await h.storage.listScopes()).toEqual(before);
  });

  it('turns writes off when the pair a scope keeps is replaced through another scope', async () => {
    const pem = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({
      type: 'pkcs8',
      format: 'pem',
    }) as string;
    // Replacing the scope with itself stores its configuration the way an import writes it.
    const same = (await post(owner, '/config/export', {})).body as object;
    expect((await post(owner, '/config/import', { replace: true, document: same })).status).toBe(200);
    const current = (await h.storage.listScopes())[0] as ScopeRow;
    const pair = (await h.storage.getCredential('cr_main')) as CredentialRow;
    await h.storage.applyScopeImport({
      newCredentials: [
        {
          ...pair,
          id: 'cr_adm',
          name: 'adm',
          kind: 'admin-key-pair',
          gateway: 'sandbox',
          sealed: await sealAdminKeyPair(h.ring, 'cr_adm', {
            apiKey: 'lb-test-admin-key-0001',
            privateKey: pem,
          }),
        },
      ],
      changedCredentials: [],
      newScopes: [],
      changedScopes: [
        { row: { ...current, adminCredentialId: 'cr_adm', adminWrites: true }, expect: current },
      ],
      audits: [],
    });
    const exported = (await post(owner, '/config/export', {})).body as { scopes: { config: unknown }[] };
    const send = (apiKey: string) =>
      post(owner, '/config/import', {
        replace: true,
        withAdminKeys: true,
        document: doc(
          [
            { ...exported.scopes[0], adminCredential: null },
            { name: 'other', config: exported.scopes[0]?.config, credential: 'sf2', adminCredential: 'adm' },
          ],
          [
            { name: 'cr_main', kind: 'storefront-key' },
            { name: 'sf2', kind: 'storefront-key', key: NEW_KEY },
            { name: 'adm', kind: 'admin-key-pair', gateway: 'sandbox', apiKey, privateKey: pem },
          ],
        ),
      });
    // The new admin key may not be the storefront key of the scope that keeps the pair.
    expect((await send(FAKE_API_KEY)).status).toBe(400);
    const r = await send('lb-test-admin-key-0002');
    expect(r.status, r.text).toBe(200);
    expect(r.body).toMatchObject({ writesTurnedOff: [current.name] });
    expect((await h.storage.getScope(current.id))?.adminWrites).toBe(false);
  });
});
