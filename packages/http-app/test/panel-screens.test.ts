// SPDX-License-Identifier: Apache-2.0
// The admin screens (P5-04) through the real mounted app: sessions are created directly in storage (a known cookie secret
// and CSRF token), pages and forms are driven over HTTP exactly as a browser would, and every write is checked through
// what the admin API stored.
import { sha256Hex } from '@livesearch-bridge/auth';
import type { DeviceTokenRow, Role } from '@livesearch-bridge/storage';
import { afterEach, describe, expect, it } from 'vitest';
import { pageProblems } from '../../admin-ui/test/scan.ts';
import { FakeGitHub } from '../../auth/test/helpers/fake-idp.ts';
import { adminTestKeys, FAKE_ADMIN_API_KEY } from '../../core/test/harness/index.ts';
import {
  FAKE_API_KEY,
  FAKE_ENVIRONMENT_ID,
  FAKE_STORE,
  type Harness,
  HOST,
  makeHarness,
  noAudit,
} from './harness.ts';

const ORIGIN = `http://${HOST}`;
const HOSTILE = `<script>alert(1)</script>"'&`;
const CSRF = 'c'.repeat(43);

let harnesses: Harness[] = [];
afterEach(async () => {
  await Promise.all(harnesses.map((h) => h.close()));
  harnesses = [];
});

interface Who {
  readonly id: string;
  readonly cookie: string;
}

async function world() {
  const gh = new FakeGitHub();
  const h = await makeHarness({
    admin: true,
    identityEnv: {
      LB_PUBLIC_URL: ORIGIN,
      LB_GITHUB_CLIENT_ID: 'gh-client-id',
      LB_GITHUB_CLIENT_SECRET: gh.clientSecret,
    },
    identityFetch: gh.fetch,
  });
  harnesses.push(h);
  const who = new Map<string, Who>();
  let n = 0;
  /** A user with a live session whose cookie and CSRF token the test knows. */
  async function person(id: string, role: Role, name = id): Promise<Who> {
    const now = h.clock.now();
    await h.storage.createUser(
      { id, email: `${id}@example.test`, name, role, disabledAt: null, createdAt: now },
      noAudit(),
    );
    const secret = `${String(++n).padStart(2, '0')}${'s'.repeat(41)}`;
    await h.storage.createSession(
      {
        id: `ses-${id}`,
        userId: id,
        hash: await sha256Hex(secret),
        csrf: CSRF,
        provider: 'github',
        createdAt: now,
        lastSeenAt: now,
        authAt: now,
        expiresAt: now + 8 * 3_600_000,
        revokedAt: null,
        tokenId: null,
      },
      5,
      now,
      noAudit(),
    );
    const w = { id, cookie: `lb_session=${secret}` };
    who.set(id, w);
    return w;
  }
  const get = (path: string, w: Who) => h.request(path, { headers: { cookie: w.cookie } });
  const post = (
    path: string,
    form: Record<string, string | string[]>,
    w: Who,
    csrf: string | null = CSRF,
  ) => {
    const body = new URLSearchParams();
    if (csrf !== null) body.set('_csrf', csrf);
    for (const [k, v] of Object.entries(form)) for (const x of Array.isArray(v) ? v : [v]) body.append(k, x);
    return h.request(path, {
      method: 'POST',
      headers: {
        cookie: w.cookie,
        'content-type': 'application/x-www-form-urlencoded',
        origin: ORIGIN,
        'sec-fetch-site': 'same-origin',
      },
      body: body.toString(),
    });
  };
  const owner = await person('owner', 'owner', 'Olga');
  const admin = await person('adm', 'admin', 'Adam');
  const member = await person('mem', 'member', 'Mia');
  return { h, gh, owner, admin, member, person, get, post };
}
type World = Awaited<ReturnType<typeof world>>;

const flashOf = (res: Response): string | null => {
  const line = res.headers.getSetCookie().find((l) => l.startsWith('lb_flash='));
  return line === undefined ? null : (line.split(';')[0]?.slice('lb_flash='.length) ?? null);
};
const locationOf = (res: Response): string => res.headers.get('location') ?? '';
const html = async (res: Response): Promise<string> => res.text();
const hrefs = (page: string, pattern: RegExp): string[] =>
  [...page.matchAll(/href="([^"]*)"/g)]
    .map((m) => (m[1] ?? '').replaceAll('&amp;', '&'))
    .filter((h) => pattern.test(h));

/** A synthetic store: a credential with the fake key, a search scope on it and a workspace with a grant. */
async function seedStore(w: World) {
  const ws = await w.h.addWorkspace('outdoor', 'mem');
  return {
    ws,
    credentialId: 'cr_outdoor',
    scopeId: 'sc_outdoor',
    workspaceId: ws.id,
    grantId: 'gr_outdoor_mem',
  };
}

const SCREENS = (s: Awaited<ReturnType<typeof seedStore>>): string[] => [
  '/admin',
  '/admin/credentials',
  `/admin/credentials/${s.credentialId}`,
  '/admin/admin-credentials/new',
  '/admin/scopes',
  '/admin/scopes/new',
  '/admin/scopes/new?api=search',
  '/admin/scopes/new?api=catalog-service',
  '/admin/scopes/new?api=optimizer',
  `/admin/scopes/${s.scopeId}`,
  '/admin/workspaces',
  '/admin/workspaces/new',
  `/admin/workspaces/${s.workspaceId}`,
  `/admin/grants/${s.grantId}`,
  '/admin/users',
  '/admin/users/mem',
  '/admin/users/owner',
  '/admin/tokens',
  '/admin/tokens?user=mem',
];

describe('the screens render for owners and admins', () => {
  it('shows every screen with hostile names escaped and nothing inline', async () => {
    const w = await world();
    const s = await seedStore(w);
    // Hostile text where people type it: names, emails are checked by the API, so store directly what it would refuse.
    await w.h.storage.createUser(
      { id: 'hos', email: null, name: HOSTILE, role: 'member', disabledAt: null, createdAt: w.h.clock.now() },
      noAudit(),
    );
    await w.h.storage.createToken(
      {
        id: 'tok-hos',
        userId: 'hos',
        name: HOSTILE,
        scope: 'mcp',
        prefix: 'HOSTILE1',
        hash: 'a'.repeat(64),
        createdAt: w.h.clock.now(),
        expiresAt: w.h.clock.now() + 1000,
        lastUsedAt: null,
        revokedAt: null,
      },
      noAudit(),
    );
    await w.h.storage.createGrant(
      {
        id: 'gr-hos',
        workspaceId: s.workspaceId,
        userId: 'hos',
        scopes: null,
        groups: null,
        tools: null,
        callBudget: null,
        createdAt: w.h.clock.now(),
      },
      noAudit(),
    );
    for (const who of [w.owner, w.admin]) {
      for (const path of [
        ...SCREENS(s),
        '/admin/users/hos',
        '/admin/tokens?user=hos',
        '/admin/grants/gr-hos',
      ]) {
        const res = await w.get(path, who);
        expect(res.status, `${who.id} ${path}`).toBe(200);
        expect(res.headers.get('content-security-policy')).toContain("script-src 'self'");
        const page = await html(res);
        expect(pageProblems(page), path).toEqual([]);
        expect(page, path).not.toContain('<script>alert');
        expect(page, path).not.toContain(`value="${HOSTILE}"`);
      }
    }
    const users = await html(await w.get('/admin/users', w.owner));
    expect(users).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
  });

  it('puts every screen in the navigation of owners and admins only', async () => {
    const w = await world();
    const nav = await html(await w.get('/admin', w.member));
    for (const label of ['Credentials', 'Scopes', 'Workspaces', 'Users', 'Tokens']) {
      expect(nav).not.toContain(`>${label}</a>`);
    }
    const adminNav = await html(await w.get('/admin', w.admin));
    for (const label of ['Credentials', 'Scopes', 'Workspaces', 'Users', 'Tokens']) {
      expect(adminNav).toContain(`>${label}</a>`);
    }
  });
});

describe('members have no admin screen', () => {
  it('get the refusal page for every screen and every form post, even with a valid token', async () => {
    const w = await world();
    const s = await seedStore(w);
    for (const path of SCREENS(s).filter((p) => p !== '/admin')) {
      const res = await w.get(path, w.member);
      expect(res.status, path).toBe(403);
      const page = await html(res);
      expect(page).not.toContain('Olga');
      expect(page).not.toContain('outdoor');
    }
    const targets: Array<[string, Record<string, string | string[]>]> = [
      ['/admin/credentials', { name: 'x', key: 'k'.repeat(20) }],
      [`/admin/credentials/${s.credentialId}/key`, { key: 'k'.repeat(20) }],
      [`/admin/credentials/${s.credentialId}/test`, {}],
      [`/admin/credentials/${s.credentialId}/delete`, { confirm: 'yes' }],
      ['/admin/admin-credentials', { name: 'x', apiKey: 'k'.repeat(20), privateKey: 'p'.repeat(80) }],
      ['/admin/admin-credentials/ghost/key', { apiKey: 'k'.repeat(20), privateKey: 'p'.repeat(80) }],
      ['/admin/admin-credentials/ghost/test', {}],
      ['/admin/admin-credentials/ghost/delete', { confirm: 'yes' }],
      [`/admin/scopes/${s.scopeId}/admin-credential`, { adminCredentialId: 'ghost' }],
      [`/admin/scopes/${s.scopeId}/admin-credential/delete`, { confirm: 'yes' }],
      ['/admin/scopes', { api: 'search', name: 'x' }],
      [`/admin/scopes/${s.scopeId}`, { environmentId: 'x' }],
      [`/admin/scopes/${s.scopeId}/test`, {}],
      [`/admin/scopes/${s.scopeId}/delete`, { confirm: 'yes' }],
      ['/admin/workspaces', { name: 'x' }],
      [`/admin/workspaces/${s.workspaceId}`, { groups: ['core'] }],
      [`/admin/workspaces/${s.workspaceId}/scopes`, { scopes: '' }],
      [`/admin/workspaces/${s.workspaceId}/disable`, { confirm: 'yes' }],
      [`/admin/workspaces/${s.workspaceId}/enable`, {}],
      [`/admin/workspaces/${s.workspaceId}/delete`, { confirm: 'yes' }],
      [`/admin/workspaces/${s.workspaceId}/grants`, { userId: 'adm' }],
      [`/admin/grants/${s.grantId}`, { callBudget: '1' }],
      [`/admin/grants/${s.grantId}/delete`, { confirm: 'yes' }],
      ['/admin/users', { name: 'x', role: 'owner' }],
      ['/admin/users/adm', { name: 'x', role: 'owner' }],
      ['/admin/users/adm/disable', { confirm: 'yes' }],
      ['/admin/users/adm/enable', {}],
      ['/admin/users/adm/delete', { confirm: 'yes' }],
      ['/admin/users/adm/revoke-tokens', { confirm: 'yes' }],
      ['/admin/users/adm/setup-code', {}],
      ['/admin/sessions/ses-adm/revoke', { user: 'adm' }],
      ['/admin/identities/x/delete', { confirm: 'yes' }],
      ['/admin/tokens', { userId: 'mem', name: 'x' }],
      ['/admin/tokens/tok_mem/revoke', { confirm: 'yes' }],
    ];
    for (const [path, form] of targets) {
      const res = await w.post(path, form, w.member);
      expect(res.status, path).toBe(403);
    }
    // Nothing changed.
    expect((await w.h.storage.getUser('adm'))?.role).toBe('admin');
    expect(await w.h.storage.getCredential(s.credentialId)).toBeDefined();
    expect(await w.h.storage.getWorkspace(s.workspaceId)).toBeDefined();
  });

  it('are refused by the admin API too, not only by the pages', async () => {
    const w = await world();
    const token = await w.h.addUser('mem2', 'member', 'admin');
    expect([401, 403]).toContain((await w.h.request('/admin/v1/users', { token })).status);
  });
});

describe('forms are protected', () => {
  it('refuse a post without the CSRF field, with a wrong one, or from another origin', async () => {
    const w = await world();
    const s = await seedStore(w);
    const attempts = [
      await w.post(`/admin/scopes/${s.scopeId}/delete`, { confirm: 'yes' }, w.owner, null),
      await w.post(`/admin/scopes/${s.scopeId}/delete`, { confirm: 'yes' }, w.owner, 'x'.repeat(43)),
      await w.h.request(`/admin/scopes/${s.scopeId}/delete`, {
        method: 'POST',
        headers: {
          cookie: w.owner.cookie,
          'content-type': 'application/x-www-form-urlencoded',
          origin: 'https://evil.test',
        },
        body: new URLSearchParams({ _csrf: CSRF, confirm: 'yes' }).toString(),
      }),
    ];
    for (const res of attempts) expect(res.status).toBe(403);
    expect(await w.h.storage.getScope(s.scopeId)).toBeDefined();
  });

  it('delete nothing without the confirmation field', async () => {
    const w = await world();
    const s = await seedStore(w);
    const res = await w.post(`/admin/workspaces/${s.workspaceId}/delete`, {}, w.owner);
    expect(res.status).toBe(303);
    expect(await w.h.storage.getWorkspace(s.workspaceId)).toBeDefined();
  });
});

describe('the admin group in the panel forms (ADR-0020)', () => {
  it('offers the admin box to an owner only, keeps an existing one for an administrator, and explains a refusal', async () => {
    const w = await world();
    const s = await seedStore(w);
    const page = (who: Who) => w.get(`/admin/workspaces/${s.workspaceId}`, who).then((r) => r.text());
    const adminBox = /name="groups"[^>]*value="admin"/;
    const hidden = /type="hidden"[^>]*name="groups"[^>]*value="admin"/;
    // Without the group on the workspace: an owner can tick it, an administrator sees nothing.
    expect(await page(w.owner)).toMatch(adminBox);
    const adminView = await page(w.admin);
    expect(adminView).not.toMatch(adminBox);
    expect(adminView).not.toMatch(hidden);
    // With it on: the administrator's form carries it unchanged, so saving never drops it.
    await w.h.storage.updateWorkspace(
      s.workspaceId,
      { groups: ['core', 'search', 'admin'] },
      w.h.clock.now(),
      noAudit(),
    );
    const withAdmin = await page(w.admin);
    expect(withAdmin).toMatch(hidden);
    expect(withAdmin).toContain('only an owner can change it');
    // A grant of such a workspace says admin is never implied.
    expect(withAdmin).toContain('except admin and writes, which are never implied');
    // A refusal from the API is explained.
    const refused = await w.post(
      `/admin/workspaces/${s.workspaceId}/grants`,
      { userId: 'adm', groups: ['core', 'admin'] },
      w.admin,
    );
    expect(flashOf(refused)).toBe('not_allowed');
  });
});

describe('giving writes or admin (ADR-0021)', () => {
  it('shows the owner who the person is, on the grant screen they land on', async () => {
    const w = await world();
    const s = await seedStore(w);
    await w.h.storage.updateWorkspace(
      s.workspaceId,
      { groups: ['core', 'search', 'writes'] },
      w.h.clock.now(),
      noAudit(),
    );
    await w.h.storage.bindIdentity(
      { id: 'idn-adm', userId: 'adm', provider: 'github', subject: '7', createdAt: 1 },
      noAudit(),
    );
    const created = await w.post(
      `/admin/workspaces/${s.workspaceId}/grants`,
      { userId: 'adm', groups: ['core', 'writes'] },
      w.owner,
    );
    expect(locationOf(created)).toMatch(/^\/admin\/grants\//);
    const page = await html(await w.get(locationOf(created), w.owner));
    expect(page).toContain('Check who this is');
    expect(page).toContain('adm@example.test');
    expect(page).toContain('for the first time signs');
    expect(await w.h.storage.listIdentities('adm')).toEqual([]);
    expect(await html(await w.get(locationOf(created).split('?')[0] as string, w.admin))).not.toContain(
      'Check who this is',
    );
  });
});

describe('re-authentication', () => {
  it('sends a stale session to /auth/reauth and back to the page', async () => {
    const w = await world();
    w.h.clock.advance(11 * 60_000);
    const res = await w.post('/admin/credentials', { name: 'late', key: 'k'.repeat(20) }, w.owner);
    expect(res.status).toBe(303);
    expect(locationOf(res)).toBe('/auth/reauth?next=%2Fadmin%2Fcredentials');
    expect(await w.h.storage.getCredentialByName('late')).toBeUndefined();
    // Reads and changes that need no recent sign-in still work.
    expect((await w.get('/admin/credentials', w.owner)).status).toBe(200);
    const edit = await w.post('/admin/users/mem', { name: 'Mia 2', email: 'mem@example.test' }, w.owner);
    expect(flashOf(edit)).toBe('saved');
    // Moving the identity (a changed email) is not one of them.
    const moved = await w.post('/admin/users/mem', { name: 'Mia 2', email: 'other@example.test' }, w.owner);
    expect(locationOf(moved)).toContain('/auth/reauth');
    expect((await w.h.storage.getUser('mem'))?.email).toBe('mem@example.test');
  });
});

describe('credentials', () => {
  it('adds a credential without ever showing the key, checks it, replaces it and deletes it', async () => {
    const w = await world();
    const seen: string[] = [];
    const s = await seedStore(w);
    const key = FAKE_API_KEY;
    const add = await w.post(
      '/admin/credentials',
      { name: 'shop-key', key, probe: 'scope-outdoor' },
      w.owner,
    );
    expect(add.status).toBe(303);
    expect(flashOf(add)).toBe('check_ok');
    const row = await w.h.storage.getCredentialByName('shop-key');
    expect(row?.status).toBe('ok');
    for (const path of ['/admin/credentials', `/admin/credentials/${row?.id}`]) {
      const page = await html(await w.get(path, w.owner));
      seen.push(page);
      expect(page).toContain('shop-key');
      expect(page).toContain(row?.hint ?? 'x');
    }
    expect(seen.join('')).not.toContain(key);
    expect(add.headers.get('location') ?? '').not.toContain(key);
    expect(await add.text()).not.toContain(key);

    const test = await w.post(`/admin/credentials/${row?.id}/test`, { scope: 'scope-outdoor' }, w.owner);
    expect(flashOf(test)).toBe('check_ok');
    const noScope = await w.post(`/admin/credentials/${row?.id}/test`, {}, w.owner);
    expect(flashOf(noScope)).toBe('check_needs_scope');

    const replaced = await w.post(
      `/admin/credentials/${row?.id}/key`,
      { key: `${key}z`, probe: 'scope-outdoor' },
      w.owner,
    );
    expect(replaced.status).toBe(303);
    expect((await w.h.storage.getCredentialByName('shop-key'))?.hint.endsWith('z')).toBe(true);

    // A credential a scope uses cannot be deleted; an unused one can.
    const used = await w.post(`/admin/credentials/${s.credentialId}/delete`, { confirm: 'yes' }, w.owner);
    expect(flashOf(used)).toBe('conflict');
    const gone = await w.post(`/admin/credentials/${row?.id}/delete`, { confirm: 'yes' }, w.owner);
    expect(flashOf(gone)).toBe('deleted');
    expect(await w.h.storage.getCredentialByName('shop-key')).toBeUndefined();
  });

  it('shows a rejected form again with its values and the message of the API, escaped', async () => {
    const w = await world();
    const res = await w.post('/admin/credentials', { name: `Bad ${HOSTILE}`, key: 'k'.repeat(20) }, w.owner);
    expect(res.status).toBe(400);
    const page = await html(res);
    expect(page).toContain('role="alert"');
    expect(page).not.toContain('<script>alert');
    expect(page).not.toContain('k'.repeat(20));
    expect(await w.h.storage.getCredentialByName(`Bad ${HOSTILE}`)).toBeUndefined();
  });
});

describe('admin key pairs (ADR-0020)', () => {
  const dashes = '-'.repeat(5);

  it('lets only an owner add one, never shows a secret, and attaches it to a scope', async () => {
    const w = await world();
    w.h.setUpstreamKey(undefined);
    const s = await seedStore(w);
    const keys = await adminTestKeys();
    const pem = keys.privatePem;
    const bodyOnly = pem
      .split('\n')
      .filter((l) => !l.startsWith(dashes) && l !== '')
      .join('');

    // The form: a password field and a textarea with autocomplete off, and nothing put back in them.
    const form = await html(await w.get('/admin/admin-credentials/new', w.owner));
    expect(form).toMatch(
      /<input[^>]*name="apiKey"[^>]*type="password"|<input[^>]*type="password"[^>]*name="apiKey"/,
    );
    expect(form).toMatch(
      /<textarea[^>]*name="privateKey"[^>]*autocomplete="off"|<textarea[^>]*autocomplete="off"[^>]*name="privateKey"/,
    );
    expect(form).toContain('openssl pkcs8 -topk8 -nocrypt');
    // An admin sees the explanation, not the form.
    const adminView = await html(await w.get('/admin/admin-credentials/new', w.admin));
    expect(adminView).toContain('Only an owner');
    expect(adminView).not.toContain('name="privateKey"');
    expect(
      (
        await w.post(
          '/admin/admin-credentials',
          { name: 'nope', apiKey: FAKE_ADMIN_API_KEY, privateKey: pem },
          w.admin,
        )
      ).status,
    ).toBe(303);
    expect(await w.h.storage.getCredentialByName('nope')).toBeUndefined();

    // A refused key is shown again without the secrets.
    const pkcs1 = `${dashes}BEGIN RSA PRIVATE KEY${dashes}\n${bodyOnly}\n${dashes}END RSA PRIVATE KEY${dashes}\n`;
    const refused = await w.post(
      '/admin/admin-credentials',
      { name: 'ops-admin', apiKey: FAKE_ADMIN_API_KEY, privateKey: pkcs1, gateway: 'sandbox' },
      w.owner,
    );
    const refusedPage = await html(refused);
    expect(refusedPage).toContain('openssl pkcs8');
    expect(refusedPage).not.toContain(FAKE_ADMIN_API_KEY);
    expect(refusedPage).not.toContain(bodyOnly.slice(0, 30));
    expect(refusedPage).toContain('value="ops-admin"');

    const add = await w.post(
      '/admin/admin-credentials',
      {
        name: 'ops-admin',
        apiKey: FAKE_ADMIN_API_KEY,
        privateKey: pem,
        gateway: 'production',
        probe: 'scope-outdoor',
      },
      w.owner,
    );
    expect(add.status).toBe(303);
    const row = await w.h.storage.getCredentialByName('ops-admin');
    expect(row).toMatchObject({ kind: 'admin-key-pair', gateway: 'production', status: 'ok' });
    expect(await add.text()).not.toContain(bodyOnly.slice(0, 30));

    const attach = await w.post(
      `/admin/scopes/${s.scopeId}/admin-credential`,
      { adminCredentialId: row?.id ?? '' },
      w.owner,
    );
    expect(flashOf(attach)).toBe('saved');
    expect((await w.h.storage.getScope(s.scopeId))?.adminCredentialId).toBe(row?.id);
    // The check at creation just used the credential's slot: a second one within seconds is throttled.
    const tooSoon = await w.post(`/admin/admin-credentials/${row?.id}/test`, {}, w.owner);
    expect(flashOf(tooSoon)).toBe('conflict');
    w.h.clock.advance(5_000);
    const checked = await w.post(`/admin/admin-credentials/${row?.id}/test`, {}, w.owner);
    expect(flashOf(checked)).toBe('check_ok');

    // Every page that mentions it shows gateway, hint and status only.
    const pages = [
      await html(await w.get('/admin/credentials', w.owner)),
      await html(await w.get(`/admin/admin-credentials/${row?.id}`, w.owner)),
      await html(await w.get(`/admin/scopes/${s.scopeId}`, w.owner)),
      await html(await w.get(`/admin/scopes/${s.scopeId}`, w.admin)),
    ];
    for (const page of pages) {
      expect(pageProblems(page)).toEqual([]);
      expect(page).not.toContain(FAKE_ADMIN_API_KEY);
      expect(page).not.toContain(bodyOnly.slice(0, 30));
      expect(page).not.toContain('PRIVATE KEY');
    }
    expect(pages[1]).toContain('production');
    expect(pages[2]).toContain('ops-admin (production gateway');
    // The storefront picker on the scope page offers storefront keys only.
    expect(pages[2]?.match(/<option[^>]*>ops-admin/g)).toHaveLength(1); // the admin picker only
    // An admin sees the attachment but no form to change it.
    expect(pages[3]).toContain('Only an owner can attach');

    // Detach and delete.
    const detach = await w.post(
      `/admin/scopes/${s.scopeId}/admin-credential/delete`,
      { confirm: 'yes' },
      w.owner,
    );
    expect(flashOf(detach)).toBe('saved');
    const gone = await w.post(`/admin/admin-credentials/${row?.id}/delete`, { confirm: 'yes' }, w.owner);
    expect(flashOf(gone)).toBe('deleted');
    expect(await w.h.storage.getCredentialByName('ops-admin')).toBeUndefined();
  });
});

describe('scopes', () => {
  it('guides by API kind, saves a valid scope and runs the check', async () => {
    const w = await world();
    const s = await seedStore(w);
    const choose = await html(await w.get('/admin/scopes/new', w.owner));
    expect(choose).toContain('/admin/scopes/new?api=search');
    expect(choose).toContain('/admin/scopes/new?api=optimizer');
    const form = await html(await w.get('/admin/scopes/new?api=search', w.owner));
    for (const label of [
      'Environment id',
      'Website code',
      'Store code',
      'Store view code',
      'Customer group',
      'Environment',
    ]) {
      expect(form).toContain(label);
    }
    const created = await w.post(
      '/admin/scopes',
      {
        api: 'search',
        name: 'second',
        credentialId: s.credentialId,
        environment: 'production',
        environmentId: FAKE_ENVIRONMENT_ID,
        websiteCode: FAKE_STORE.websiteCode,
        storeCode: FAKE_STORE.storeCode,
        storeViewCode: FAKE_STORE.storeViewCode,
        customerGroup: '0',
        customerGroupNames: '0=Guest\n1=General',
        storefrontUrl: 'https://shop.example.test/',
      },
      w.owner,
    );
    expect(created.status).toBe(303);
    expect(flashOf(created)).toMatch(/^check_/);
    const row = await w.h.storage.getScopeByName('second');
    expect(JSON.parse(row?.config ?? '{}')).toMatchObject({
      api: 'search',
      customerGroupNames: { '0': 'Guest' },
    });
    expect((await html(await w.get(`/admin/scopes/${row?.id}`, w.owner))).includes('0=Guest')).toBe(true);
  });

  it('explains what is wrong with a scope and keeps what was typed', async () => {
    const w = await world();
    const s = await seedStore(w);
    const bad = await w.post(
      '/admin/scopes',
      {
        api: 'search',
        name: 'oops',
        credentialId: s.credentialId,
        environmentId: 'bad id !!',
        customerGroup: 'abc',
        storeCode: HOSTILE,
      },
      w.owner,
    );
    expect(bad.status).toBe(400);
    const page = await html(bad);
    expect(page).toContain('role="alert"');
    expect(page).toContain('environment id must be 8-64');
    expect(page).not.toContain('<script>alert');
    expect(await w.h.storage.getScopeByName('oops')).toBeUndefined();
    const lines = await w.post(
      '/admin/scopes',
      {
        api: 'search',
        name: 'oops',
        credentialId: s.credentialId,
        environmentId: FAKE_ENVIRONMENT_ID,
        customerGroupNames: 'not a pair',
      },
      w.owner,
    );
    expect(lines.status).toBe(400);
    expect(await html(lines)).toContain('Customer group names must be lines');
  });

  it('creates a Commerce Optimizer scope without a key and edits and deletes scopes', async () => {
    const w = await world();
    const s = await seedStore(w);
    const created = await w.post(
      '/admin/scopes',
      {
        api: 'optimizer',
        name: 'opt',
        environment: 'sandbox',
        region: 'na1',
        tenantId: 'tenant-1',
        viewId: 'view-1',
      },
      w.owner,
    );
    expect(created.status).toBe(303);
    expect((await w.h.storage.getScopeByName('opt'))?.credentialId).toBeNull();
    const edit = await w.post(
      `/admin/scopes/${s.scopeId}`,
      {
        environment: 'production',
        environmentId: FAKE_ENVIRONMENT_ID,
        ...FAKE_STORE,
        customerGroup: '1',
        credentialId: s.credentialId,
      },
      w.owner,
    );
    expect(edit.status).toBe(303);
    expect(JSON.parse((await w.h.storage.getScope(s.scopeId))?.config ?? '{}').customerGroup).toBe('1');
    const gone = await w.post(`/admin/scopes/${s.scopeId}/delete`, { confirm: 'yes' }, w.owner);
    expect(flashOf(gone)).toBe('deleted');
    expect(await w.h.storage.getScope(s.scopeId)).toBeUndefined();
  });

  it('"Test scope" runs the probe and tells whether Live Search accepts the key', async () => {
    const w = await world();
    const s = await seedStore(w);
    const calls = w.h.upstreamKeys.length;
    const ok = await w.post(`/admin/scopes/${s.scopeId}/test`, {}, w.owner);
    expect(ok.status).toBe(303);
    expect(locationOf(ok)).toBe(`/admin/scopes/${s.scopeId}`);
    expect(flashOf(ok)).toBe('check_ok');
    expect(w.h.upstreamKeys.length).toBe(calls + 1);
    // The result is on the credential and in the audit log.
    expect((await w.h.storage.getCredential(s.credentialId))?.status).toBe('ok');
    expect(
      (await w.h.storage.queryAudit({ limit: 50 })).some(
        (r) => r.name === 'scope.test' && r.target === s.scopeId,
      ),
    ).toBe(true);
    // A second probe of the same credential straight away is refused (one at a time).
    expect(flashOf(await w.post(`/admin/scopes/${s.scopeId}/test`, {}, w.owner))).toBe('check_too_soon');
    w.h.clock.advance(3_000);
    w.h.setUpstreamKey('wrong-key-value');
    const refused = await w.post(`/admin/scopes/${s.scopeId}/test`, {}, w.owner);
    expect(['check_forbidden', 'check_auth', 'check_rejected']).toContain(flashOf(refused));
    expect((await w.h.storage.getCredential(s.credentialId))?.status).toBe('failed');
    // The page that follows shows the fixed sentence, never the key.
    const page = await html(await w.get(`/admin/scopes/${s.scopeId}`, w.owner));
    expect(page).not.toContain('wrong-key-value');
    expect(page).not.toContain(FAKE_API_KEY);
    expect((await w.post('/admin/scopes/nope/test', {}, w.owner)).headers.get('location')).toContain(
      '/admin/scopes/nope',
    );
  });

  it('answers the test route of the admin API as one run, with no key in it', async () => {
    const w = await world();
    const s = await seedStore(w);
    const token = await w.h.addUser('adm2', 'admin', 'admin');
    const res = await w.h.request(`/admin/v1/scopes/${s.scopeId}/test`, { method: 'POST', token });
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).not.toContain(FAKE_API_KEY);
    expect(JSON.parse(body)).toMatchObject({ ok: true, status: 'ok', scope: expect.any(String) });
    const member = await w.h.addUser('mem3', 'member', 'admin');
    expect([401, 403]).toContain(
      (await w.h.request(`/admin/v1/scopes/${s.scopeId}/test`, { method: 'POST', token: member })).status,
    );
    expect((await w.h.request('/admin/v1/scopes/ghost/test', { method: 'POST', token })).status).toBe(404);
  });
});

describe('workspaces and grants', () => {
  it('creates, edits, disables, enables and deletes a workspace', async () => {
    const w = await world();
    const s = await seedStore(w);
    const created = await w.post(
      '/admin/workspaces',
      {
        name: 'team-a',
        mode: 'stored',
        groups: ['core', 'search'],
        tools: 'whoami\nsearch_products',
        callBudget: '10',
        dailyQuota: '500',
        scopes: 'scope-outdoor',
        defaultScope: 'scope-outdoor',
      },
      w.admin,
    );
    expect(created.status).toBe(303);
    const row = await w.h.storage.getWorkspaceByName('team-a');
    expect(row).toMatchObject({ callBudget: 10, dailyQuota: 500, defaultScope: 'scope-outdoor' });
    expect(row?.groups).toEqual(['core', 'search']);
    expect(await w.h.storage.workspaceScopeIds(row?.id ?? '')).toEqual([s.scopeId]);
    const detail = await html(await w.get(`/admin/workspaces/${row?.id}`, w.admin));
    expect(detail).toContain('/mcp/team-a');

    const bad = await w.post(
      `/admin/workspaces/${row?.id}`,
      { groups: ['core'], callBudget: '99999999', tools: 'no_such_tool' },
      w.admin,
    );
    expect(bad.status).toBe(400);
    expect(await html(bad)).toContain('role="alert"');
    const edit = await w.post(
      `/admin/workspaces/${row?.id}`,
      { groups: ['core'], callBudget: '7', dailyQuota: '', tools: '', defaultScope: 'scope-outdoor' },
      w.admin,
    );
    expect(flashOf(edit)).toBe('saved');
    expect(await w.h.storage.getWorkspace(row?.id ?? '')).toMatchObject({
      callBudget: 7,
      dailyQuota: null,
      tools: null,
    });

    const emptied = await w.post(`/admin/workspaces/${row?.id}/scopes`, { scopes: '' }, w.admin);
    expect(emptied.status).toBe(400);
    expect(
      await w.post(`/admin/workspaces/${row?.id}/disable`, { confirm: 'yes' }, w.admin).then(flashOf),
    ).toBe('disabled');
    expect((await w.h.storage.getWorkspace(row?.id ?? ''))?.disabledAt).not.toBeNull();
    expect(await w.post(`/admin/workspaces/${row?.id}/enable`, {}, w.admin).then(flashOf)).toBe('enabled');

    const del = await w.post(`/admin/workspaces/${row?.id}/delete`, { confirm: 'yes' }, w.admin);
    expect(flashOf(del)).toBe('deleted');
    expect(await w.h.storage.getWorkspace(row?.id ?? '')).toBeUndefined();
  });

  it('shows and sets the personal-scopes switch, and redraws a refused edit with what was typed', async () => {
    const w = await world();
    const s = await seedStore(w);
    const form = await html(await w.get('/admin/workspaces/new', w.admin));
    expect(form).toContain('name="memberScopes"');
    expect(form).toContain('Members may bring their own scopes');
    const created = await w.post(
      '/admin/workspaces',
      { name: 'team-m', mode: 'stored', groups: ['core'], memberScopes: '1', scopes: 'scope-outdoor' },
      w.admin,
    );
    expect(created.status).toBe(303);
    const row = await w.h.storage.getWorkspaceByName('team-m');
    expect(row?.memberScopes).toBe(true);
    const detail = await html(await w.get(`/admin/workspaces/${row?.id}`, w.admin));
    expect(detail).toContain('Personal scopes');
    expect(detail).toContain('allowed');
    expect(detail).toMatch(/name="memberScopes"[^>]*checked|checked[^>]*name="memberScopes"/);
    expect(detail).toContain('still count against this workspace');
    // Unticked with the box drawn turns it off; without the box drawn it is left alone.
    await w.post(
      `/admin/workspaces/${row?.id}`,
      { groups: ['core'], memberScopesShown: '1', callBudget: '7' },
      w.admin,
    );
    expect((await w.h.storage.getWorkspace(row?.id ?? ''))?.memberScopes).toBe(false);
    await w.post(`/admin/workspaces/${row?.id}`, { groups: ['core'], memberScopes: '1' }, w.admin);
    expect((await w.h.storage.getWorkspace(row?.id ?? ''))?.memberScopes).toBe(false);
    // A refused edit shows the submitted values again.
    const bad = await w.post(
      `/admin/workspaces/${row?.id}`,
      {
        groups: ['core'],
        callBudget: '99999999',
        tools: 'whoami',
        memberScopesShown: '1',
        memberScopes: '1',
      },
      w.admin,
    );
    expect(bad.status).toBe(400);
    const again = await html(bad);
    expect(again).toContain('99999999');
    expect(again).toMatch(/name="memberScopes"[^>]*checked|checked[^>]*name="memberScopes"/);
    // Pass-through: no box on the detail page.
    const pt = await w.post(
      '/admin/workspaces',
      { name: 'team-p', mode: 'pass-through', groups: ['core'] },
      w.admin,
    );
    expect(pt.status).toBe(303);
    const ptRow = await w.h.storage.getWorkspaceByName('team-p');
    const ptDetail = await html(await w.get(`/admin/workspaces/${ptRow?.id}`, w.admin));
    expect(ptDetail).not.toContain('name="memberScopes"');
    void s;
  });

  it('gives access, narrows it and removes it', async () => {
    const w = await world();
    const s = await seedStore(w);
    await w.person('mem2', 'member', 'Max');
    const add = await w.post(
      `/admin/workspaces/${s.workspaceId}/grants`,
      { userId: 'mem2', groups: ['core'], callBudget: '5' },
      w.admin,
    );
    expect(flashOf(add)).toBe('created');
    const grant = (await w.h.storage.listGrants({ workspaceId: s.workspaceId, userId: 'mem2' }))[0];
    expect(grant).toMatchObject({ groups: ['core'], callBudget: 5, scopes: null });
    const dup = await w.post(`/admin/workspaces/${s.workspaceId}/grants`, { userId: 'mem2' }, w.admin);
    expect(dup.status).toBe(400);
    expect(await html(dup)).toContain('already has a grant');
    const narrow = await w.post(
      `/admin/grants/${grant?.id}`,
      { scopes: 'scope-outdoor', callBudget: '' },
      w.admin,
    );
    expect(flashOf(narrow)).toBe('saved');
    expect(await w.h.storage.getGrant(grant?.id ?? '')).toMatchObject({
      scopes: ['scope-outdoor'],
      groups: null,
      callBudget: null,
    });
    const tooMuch = await w.post(`/admin/grants/${grant?.id}`, { callBudget: '9999' }, w.admin);
    expect(tooMuch.status).toBe(400);
    const gone = await w.post(
      `/admin/grants/${grant?.id}/delete`,
      { confirm: 'yes', workspace: s.workspaceId },
      w.admin,
    );
    expect(flashOf(gone)).toBe('deleted');
    expect(locationOf(gone)).toBe(`/admin/workspaces/${s.workspaceId}`);
    expect(await w.h.storage.getGrant(grant?.id ?? '')).toBeUndefined();
  });
});

describe('users', () => {
  it('lets admins manage members and only members', async () => {
    const w = await world();
    const made = await w.post(
      '/admin/users',
      { name: 'New Person', email: 'new@example.test', role: 'member' },
      w.admin,
    );
    expect(flashOf(made)).toBe('created');
    const id = locationOf(made).split('/').pop() ?? '';
    expect(await w.h.storage.getUser(id)).toMatchObject({ role: 'member', email: 'new@example.test' });
    // An admin cannot create or promote to admin or owner, nor touch an owner or another admin.
    for (const role of ['owner', 'admin']) {
      const res = await w.post('/admin/users', { name: 'Sneaky', role }, w.admin);
      expect(flashOf(res), role).toBe('not_allowed');
    }
    expect(flashOf(await w.post(`/admin/users/${id}`, { name: 'New Person', role: 'admin' }, w.admin))).toBe(
      'not_allowed',
    );
    for (const target of ['owner']) {
      expect(flashOf(await w.post(`/admin/users/${target}`, { name: 'Pwned' }, w.admin))).toBe('not_allowed');
      expect(flashOf(await w.post(`/admin/users/${target}/disable`, { confirm: 'yes' }, w.admin))).toBe(
        'not_allowed',
      );
      expect(flashOf(await w.post(`/admin/users/${target}/delete`, { confirm: 'yes' }, w.admin))).toBe(
        'not_allowed',
      );
      expect(flashOf(await w.post(`/admin/users/${target}/revoke-tokens`, { confirm: 'yes' }, w.admin))).toBe(
        'not_allowed',
      );
    }
    expect((await w.h.storage.getUser('owner'))?.name).toBe('Olga');
    // The owner's page shows no controls to an admin.
    const page = await html(await w.get('/admin/users/owner', w.admin));
    expect(page).toContain('Only an owner can change owners and admins');
    expect(page).not.toContain('/admin/users/owner/delete');
    expect(page).not.toContain('setup-code');
    // Admins change members freely.
    expect(flashOf(await w.post(`/admin/users/${id}`, { name: 'Renamed', email: '' }, w.admin))).toBe(
      'saved',
    );
    expect(await w.h.storage.getUser(id)).toMatchObject({ name: 'Renamed', email: null });
    expect(flashOf(await w.post(`/admin/users/${id}/disable`, { confirm: 'yes' }, w.admin))).toBe('disabled');
    expect(flashOf(await w.post(`/admin/users/${id}/enable`, {}, w.admin))).toBe('enabled');
    expect(flashOf(await w.post(`/admin/users/${id}/delete`, { confirm: 'yes' }, w.admin))).toBe('deleted');
    expect(await w.h.storage.getUser(id)).toBeUndefined();
  });

  it('lets owners promote, demote and guards the last owner', async () => {
    const w = await world();
    expect(flashOf(await w.post('/admin/users/mem', { name: 'Mia', role: 'admin' }, w.owner))).toBe('saved');
    expect((await w.h.storage.getUser('mem'))?.role).toBe('admin');
    expect(flashOf(await w.post('/admin/users/mem', { name: 'Mia', role: 'member' }, w.owner))).toBe('saved');
    expect(flashOf(await w.post('/admin/users', { name: 'Second', role: 'owner' }, w.owner))).toBe('created');
    // The only other owner is the signed-in one: demoting oneself is not offered, and the API would refuse the last one.
    const self = await html(await w.get('/admin/users/owner', w.owner));
    expect(self).not.toContain('name="role"');
    const last = await w.post('/admin/users/owner/disable', { confirm: 'yes' }, w.owner);
    expect(['conflict', 'disabled']).toContain(flashOf(last));
  });

  it('shows and ends sessions, unbinds identities and issues a setup code once', async () => {
    const w = await world();
    await w.h.storage.bindIdentity(
      { id: 'idn-adm', userId: 'adm', provider: 'github', subject: '9', createdAt: w.h.clock.now() },
      noAudit(),
    );
    // Admins cannot ask for a setup code: owners only.
    expect((await w.post('/admin/users/adm/setup-code', {}, w.admin)).status).toBe(403);
    const page = await html(await w.get('/admin/users/adm', w.owner));
    expect(page).toContain('Sessions');
    expect(page).toContain('github');
    expect(page).toContain('/admin/identities/idn-adm/delete');
    expect(page).toContain('/admin/sessions/ses-adm/revoke');
    const ended = await w.post('/admin/sessions/ses-adm/revoke', { user: 'adm' }, w.owner);
    expect(flashOf(ended)).toBe('revoked');
    expect((await w.get('/admin', w.admin)).status).toBe(303);
    expect(
      flashOf(await w.post('/admin/identities/idn-adm/delete', { confirm: 'yes', user: 'adm' }, w.owner)),
    ).toBe('deleted');
    expect(await w.h.storage.getIdentity('idn-adm')).toBeUndefined();
    // Without the user field the action returns to the list, not to a page that does not exist.
    expect(locationOf(await w.post('/admin/identities/none/delete', { confirm: 'yes' }, w.owner))).toBe(
      '/admin/users',
    );

    const code = await w.post('/admin/users/adm/setup-code', { minutes: '10' }, w.owner);
    expect(code.status).toBe(201);
    expect(code.headers.get('cache-control')).toContain('no-store');
    const shown = await html(code);
    const secret = /id="setup-code-value">([^<]+)</.exec(shown)?.[1] ?? '';
    expect(secret.length).toBeGreaterThan(8);
    expect(shown).toContain('data-copy="setup-code-value"');
    const reload = await html(await w.get('/admin/users/adm', w.owner));
    expect(reload).not.toContain(secret);
  });
});

describe('tokens', () => {
  it('creates a token, shows its secret once, lists only the prefix, and revokes', async () => {
    const w = await world();
    const made = await w.post(
      '/admin/tokens',
      { userId: 'mem', name: 'Laptop <agent>', scope: 'mcp', expiresInDays: '30' },
      w.admin,
    );
    expect(made.status).toBe(201);
    expect(made.headers.get('cache-control')).toContain('no-store');
    const shown = await html(made);
    const secret = /id="token-value">([^<]+)</.exec(shown)?.[1] ?? '';
    expect(secret).toMatch(/^lbt_/);
    expect(pageProblems(shown)).toEqual([]);
    for (const path of ['/admin/tokens', '/admin/tokens?user=mem', '/admin/users/mem']) {
      const page = await html(await w.get(path, w.admin));
      expect(page, path).not.toContain(secret);
    }
    const list = await html(await w.get('/admin/tokens?user=mem', w.admin));
    expect(list).toContain('Laptop &lt;agent&gt;');
    const row = (await w.h.storage.listTokens('mem')).find((t) => t.name === 'Laptop <agent>');
    expect(row).toBeDefined();
    // The token works against /mcp (it reaches the router, not a 401) and stops working once revoked.
    expect(
      (
        await w.h.request('/mcp/outdoor', {
          method: 'POST',
          token: secret,
          body: '{}',
          headers: { 'content-type': 'application/json' },
        })
      ).status,
    ).not.toBe(401);
    expect(
      flashOf(await w.post(`/admin/tokens/${row?.id}/revoke`, { confirm: 'yes', user: 'mem' }, w.admin)),
    ).toBe('revoked');
    expect(
      (
        await w.h.request('/mcp/outdoor', {
          method: 'POST',
          token: secret,
          body: '{}',
          headers: { 'content-type': 'application/json' },
        })
      ).status,
    ).toBe(401);
    expect(flashOf(await w.post('/admin/users/mem/revoke-tokens', { confirm: 'yes' }, w.admin))).toBe(
      'revoked',
    );
  });

  it('keeps the owner boundary: admins cannot mint or revoke tokens of owners, and cannot see them', async () => {
    const w = await world();
    await w.h.addUser('owner', 'owner');
    await w.h.storage.createToken(
      {
        ...((await w.h.storage.listTokens('owner'))[0] as DeviceTokenRow),
        id: 'tok-owner-2',
        name: 'owner-secret-name',
        prefix: 'OWNERPRE',
      },
      noAudit(),
    );
    const denied = await w.post('/admin/tokens', { userId: 'owner', name: 'x' }, w.admin);
    expect(flashOf(denied)).toBe('not_allowed');
    const adminScope = await w.post('/admin/tokens', { userId: 'mem', name: 'x', scope: 'admin' }, w.admin);
    expect(adminScope.status).toBe(400);
    const ownerList = await html(await w.get('/admin/tokens', w.admin));
    expect(ownerList).not.toContain('owner-secret-name');
    expect(ownerList).not.toContain('OWNERPRE');
    const asOwner = await html(await w.get('/admin/tokens', w.owner));
    expect(asOwner).toContain('owner-secret-name');
    const stale = (await w.h.storage.listTokens('owner'))[0];
    expect(flashOf(await w.post(`/admin/tokens/${stale?.id}/revoke`, { confirm: 'yes' }, w.admin))).toBe(
      'not_allowed',
    );
  });

  it('asks a stale session to sign in again before minting a token', async () => {
    const w = await world();
    w.h.clock.advance(11 * 60_000);
    const res = await w.post('/admin/tokens', { userId: 'mem', name: 'x' }, w.owner);
    expect(res.status).toBe(303);
    expect(locationOf(res)).toBe('/auth/reauth?next=%2Fadmin%2Ftokens');
  });
});

describe('keyset paging', () => {
  async function manyUsers(w: World, count: number, from = 0): Promise<void> {
    for (let i = from; i < from + count; i++) {
      await w.h.storage.createUser(
        {
          id: `p${String(i).padStart(4, '0')}`,
          email: null,
          name: `Person ${i}`,
          role: 'member',
          disabledAt: null,
          createdAt: w.h.clock.now(),
        },
        noAudit(),
      );
    }
  }

  it('walks a list forwards and back with opaque cursors, and refuses a tampered one', async () => {
    const w = await world();
    await manyUsers(w, 60);
    const seen: string[] = [];
    let path = '/admin/users';
    let pages = 0;
    for (;;) {
      const page = await html(await w.get(path, w.owner));
      pages++;
      for (const m of page.matchAll(/href="\/admin\/users\/(p\d{4})"/g)) seen.push(m[1] ?? '');
      const next = hrefs(page, /rel="next"/).length;
      const link = /<a class="button button-secondary" href="([^"]+)" rel="next"/.exec(page)?.[1];
      if (link === undefined) {
        expect(next).toBe(0);
        break;
      }
      expect(link).toMatch(/^\/admin\/users\?cursor=[A-Za-z0-9_-]+$/);
      path = link.replaceAll('&amp;', '&');
      expect(pages).toBeLessThan(10);
    }
    expect(pages).toBeGreaterThanOrEqual(3);
    expect(new Set(seen).size).toBe(60);
    expect(seen).toEqual([...seen].sort());
    // The last page links back, and the first page of that walk is reachable from it.
    const last = await html(await w.get(path, w.owner));
    const prev = /href="([^"]+)" rel="prev"/.exec(last)?.[1]?.replaceAll('&amp;', '&');
    expect(prev).toBeDefined();
    const back = await html(await w.get(prev ?? '', w.owner));
    expect(back).toContain('Person');
    // A tampered cursor is refused by the API (400) and the person lands on a notice; a malformed one is ignored.
    const tampered = await w.get('/admin/users?cursor=AAAAAAAA', w.owner);
    expect(tampered.status).toBe(303);
    expect(flashOf(tampered)).toBe('invalid');
    const junk = await w.get('/admin/users?cursor=%3Cscript%3E', w.owner);
    expect(junk.status).toBe(200);
  });

  it('costs the same number of database queries whatever the size of the table', async () => {
    const w = await world();
    const s = await seedStore(w);
    await manyUsers(w, 40);
    const cost = async (path: string): Promise<number> => {
      const before = w.h.queries();
      expect((await w.get(path, w.owner)).status).toBe(200);
      return w.h.queries() - before;
    };
    const paths = [
      '/admin/users',
      '/admin/credentials',
      '/admin/scopes',
      '/admin/workspaces',
      `/admin/workspaces/${s.workspaceId}`,
      '/admin/tokens',
      '/admin/users/mem',
    ];
    const small = new Map<string, number>();
    for (const p of paths) small.set(p, await cost(p));
    // Many more rows of every kind.
    await manyUsers(w, 300, 100);
    for (let i = 0; i < 60; i++) {
      await w.h.addWorkspace(`bulk${i}`, 'mem');
    }
    for (const p of paths) expect(await cost(p), p).toBe(small.get(p));
  });

  it('pages every admin API list, keeps the full list without paging parameters, and refuses bad cursors', async () => {
    const w = await world();
    await manyUsers(w, 7);
    const token = await w.h.addUser('adm9', 'admin', 'admin');
    const call = async (path: string) => {
      const res = await w.h.request(`/admin/v1${path}`, { token });
      return {
        status: res.status,
        body: (await res.json()) as {
          items: Array<{ id: string }>;
          next?: string | null;
          prev?: string | null;
        },
      };
    };
    const full = await call('/users');
    expect(full.status).toBe(200);
    expect(full.body.items.length).toBeGreaterThanOrEqual(10);
    expect(full.body.next).toBeUndefined();
    const p1 = await call('/users?limit=4');
    expect(p1.body.items).toHaveLength(4);
    expect(p1.body.prev).toBeNull();
    const p2 = await call(`/users?limit=4&cursor=${p1.body.next}`);
    expect((p2.body.items[0]?.id ?? '') > (p1.body.items[3]?.id ?? '')).toBe(true);
    expect(p2.body.prev).not.toBeNull();
    const back = await call(`/users?limit=4&cursor=${p2.body.prev}`);
    expect(back.body.items.map((u) => u.id)).toEqual(p1.body.items.map((u) => u.id));
    for (const bad of ['!!', 'AAAA', btoa('x:y'), btoa('a:'), 'a'.repeat(300)]) {
      expect((await call(`/users?cursor=${bad.replaceAll('=', '')}`)).status, bad).toBe(400);
    }
    expect((await call('/users?limit=0')).body.items).toHaveLength(1);
    expect((await call('/users?limit=999')).status).toBe(200);
    expect((await call('/users?limit=abc')).status).toBe(400);
    for (const path of ['/credentials', '/scopes', '/workspaces', '/grants', '/tokens']) {
      const r = await call(`${path}?limit=2`);
      expect(r.status, path).toBe(200);
      expect(r.body).toHaveProperty('next');
    }
  });
});

describe('overview', () => {
  it('links to the management screens without counting anything', async () => {
    const w = await world();
    const before = w.h.queries();
    const page = await html(await w.get('/admin', w.owner));
    for (const href of [
      '/admin/credentials',
      '/admin/scopes',
      '/admin/workspaces',
      '/admin/users',
      '/admin/tokens',
    ]) {
      expect(page).toContain(`href="${href}"`);
    }
    // The session lookup and nothing that scans a table.
    expect(w.h.queries() - before).toBeLessThanOrEqual(3);
  });
});
