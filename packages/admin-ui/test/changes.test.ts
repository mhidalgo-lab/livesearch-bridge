// SPDX-License-Identifier: Apache-2.0
// The change screens and the write switches of the workspace and scope forms (ADR-0021), against the admin API contract.
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { createAdminUi } from '../src/app.ts';
import type { ApiChange, ChangeStatus } from '../src/screens/shared.tsx';
import type { ApiMethod, ApiResult, PanelRole } from '../src/types.ts';
import { fakeDeps, HOSTILE, panelFor } from './fake-deps.ts';
import { pageProblems } from './scan.ts';

type Answers = (method: ApiMethod, path: string, body: unknown) => ApiResult | undefined;

function mounted(role: PanelRole | null, answers: Answers) {
  const fake = fakeDeps(role);
  const app = new Hono();
  app.route(
    '/admin',
    createAdminUi({
      ...fake.deps,
      api: async (_c, method, path, body) => {
        fake.calls.push({ method, path, body });
        return answers(method, path, body) ?? { status: 200, body: { items: [] } };
      },
    }),
  );
  const post = (path: string, fields: Record<string, string | string[]> = {}, csrf = 'csrf-token-1') => {
    const form = new URLSearchParams({ _csrf: csrf });
    for (const [k, v] of Object.entries(fields)) for (const x of [v].flat()) form.append(k, x);
    return app.request(path, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
    });
  };
  return { app, fake, post };
}

const CHANGE: ApiChange = {
  id: 'chg_1',
  workspaceId: 'ws_1',
  workspaceName: 'base-camp',
  scopeName: 'summit',
  storeView: 'production, store view default',
  tool: 'create_synonym_group',
  title: 'Create a synonym group',
  item: '"tent"',
  live: true,
  status: 'pending',
  warnings: ['1 other synonym group(s) already use one of these words.'],
  unchanged: [],
  diff: [
    { field: 'kind', before: '', after: 'equivalent' },
    { field: 'terms', before: '', after: '"tent", "shelter"' },
  ],
  preview: {
    title: 'live results today',
    columns: ['sku', 'name'],
    rows: [{ sku: 'T-1', name: 'Ridge tent' }],
  },
  requesterId: 'u_2',
  requesterName: 'Theo Ridgeway',
  createdAt: Date.UTC(2026, 0, 2, 10, 0),
  expiresAt: Date.UTC(2026, 0, 2, 10, 30),
  decidedByName: null,
  decidedAt: null,
  via: null,
  finishedAt: null,
  outcome: null,
  undoOf: null,
  canApprove: true,
  canReject: true,
  blockedReason: null,
};

const one =
  (over: Partial<ApiChange> = {}, decision?: ApiResult): Answers =>
  (method) =>
    method === 'GET' ? { status: 200, body: { ...CHANGE, ...over } } : decision;

const detail = async (over: Partial<ApiChange> = {}, role: PanelRole = 'member') => {
  const res = await mounted(role, one(over)).app.request('/admin/changes/chg_1');
  expect(res.status).toBe(200);
  const html = await res.text();
  expect(pageProblems(html)).toEqual([]);
  return html;
};

const textOf = (html: string): string =>
  html
    .split('<')
    .map((part, i) => (i === 0 ? part : part.slice(part.indexOf('>') + 1)))
    .join('')
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&');

describe('the list of changes', () => {
  const list =
    (items: readonly ApiChange[], next: string | null = null): Answers =>
    (_m, path) =>
      path.startsWith('/admin/v1/changes')
        ? { status: 200, body: { items, next, prev: null } }
        : { status: 200, body: { items: [{ id: 'ws_1', name: 'base-camp' }] } };

  it('is for every signed-in role; only owners and admins get the workspace picker', async () => {
    for (const role of ['owner', 'admin', 'member'] as const) {
      const { app, fake } = mounted(role, list([CHANGE]));
      const res = await app.request('/admin/changes');
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(pageProblems(html)).toEqual([]);
      expect(html).toContain('href="/admin/changes/chg_1"');
      expect(html).toContain('pending');
      expect(html).toContain('<strong>live</strong>');
      expect(html.includes('<select')).toBe(role !== 'member');
      expect(fake.calls.some((c) => c.path.startsWith('/admin/v1/workspaces'))).toBe(role !== 'member');
    }
  });

  it('passes a workspace filter and a cursor on, keeps both in the pager and ignores a malformed id', async () => {
    const { app, fake } = mounted('member', list([CHANGE], 'cur2'));
    const html = await (await app.request('/admin/changes?workspaceId=ws_1&cursor=cur1')).text();
    expect(fake.calls[0]?.path).toBe('/admin/v1/changes?limit=25&workspaceId=ws_1&cursor=cur1');
    expect(html).toContain('href="/admin/changes?workspaceId=ws_1&amp;cursor=cur2"');
    expect(html).toContain('Show all workspaces');
    await app.request('/admin/changes?workspaceId=%3Cx%3E');
    expect(fake.calls.at(-1)?.path).toBe('/admin/v1/changes?limit=25');
  });

  it('shows an empty state when there is nothing, or the API refuses', async () => {
    for (const answer of [
      { status: 200, body: { items: [], next: null, prev: null } },
      { status: 403, body: { error: { code: 'LB_ADMIN_FORBIDDEN', message: 'no' } } },
    ]) {
      const res = await mounted('member', () => answer).app.request('/admin/changes');
      expect(res.status).toBe(200);
      expect(await res.text()).toContain('No changes to show');
    }
  });

  it('redirects signed-out requests', async () => {
    const { app } = mounted(null, () => undefined);
    for (const path of ['/admin/changes', '/admin/changes/chg_1']) {
      expect((await app.request(path)).status).toBe(303);
    }
  });
});

describe('hostile text', () => {
  const hostile: ApiChange = {
    ...CHANGE,
    workspaceId: HOSTILE,
    workspaceName: HOSTILE,
    scopeName: HOSTILE,
    storeView: HOSTILE,
    tool: HOSTILE,
    title: HOSTILE,
    item: HOSTILE,
    warnings: [HOSTILE],
    diff: [{ field: HOSTILE, before: HOSTILE, after: `https://evil.test/ ${HOSTILE}` }],
    unchanged: [{ field: HOSTILE, value: HOSTILE }],
    preview: { title: HOSTILE, columns: [HOSTILE], rows: [{ [HOSTILE]: HOSTILE }] },
    requesterName: HOSTILE,
    decidedByName: HOSTILE,
    decidedAt: 1,
    outcome: HOSTILE,
    undoOf: HOSTILE,
    status: 'failed',
  };

  it('is only ever text, on the list and on the page', async () => {
    const detailPage = await (
      await mounted('owner', () => ({ status: 200, body: hostile })).app.request('/admin/changes/chg_1')
    ).text();
    const listPage = await (
      await mounted('member', () => ({ status: 200, body: { items: [hostile] } })).app.request(
        '/admin/changes',
      )
    ).text();
    for (const html of [detailPage, listPage]) {
      expect(html).not.toContain('<script>alert');
      expect(html).not.toContain('<img');
      expect(html).not.toContain('href="https://evil.test');
      expect(pageProblems(html)).toEqual([]);
    }
  });

  it('shows the whole difference, with hidden characters as codes and each quoted value isolated', async () => {
    const long = `"${'a'.repeat(5000)}END"`;
    const after = '"\u05d0\u05d1", "\u05d2\u202e\u05d3",  "two  spaces"';
    const html = await detail({ diff: [{ field: 'terms', before: long, after }] });
    expect(html).toContain('a'.repeat(5000));
    expect(html).not.toContain('\u202e');
    expect(textOf(html)).toContain('"\u05d0\u05d1", "\u05d2\\u{202E}\u05d3",  "two  spaces"');
    expect(html).toContain('<bdi>&quot;\u05d0\u05d1&quot;</bdi>, <bdi>');
    expect(html).toContain('class="untrusted" dir="ltr"');
  });
});

describe('the approval page', () => {
  it('states who, where, when, the warnings, the difference and the preview', async () => {
    const html = await detail();
    for (const text of [
      '<h1>Create a synonym group</h1>',
      'LIVE: approving puts this in front of shoppers, at once or when its schedule starts.',
      'base-camp',
      'summit',
      'store view default',
      'Theo Ridgeway',
      '2026-01-02 10:00 UTC',
      '2026-01-02 10:30 UTC',
      'already use one of these words',
      '<th scope="col">Before</th>',
      '<th scope="row">terms</th>',
      'live results today',
      'Ridge tent',
    ])
      expect(html).toContain(text);
  });

  it('asks twice for a live change and once for one that is not live, each form with the CSRF token', async () => {
    const live = await detail();
    expect(live).toContain('<details class="confirm">');
    expect(live).toContain('name="confirm" value="yes"');
    expect(live).toContain('Approve and make it live');
    expect(live).toContain('action="/admin/changes/chg_1/reject"');
    expect(live.match(/name="_csrf" value="csrf-token-1"/g)?.length).toBeGreaterThanOrEqual(3);
    const quiet = await detail({ live: false });
    expect(quiet).toContain('Not live: shoppers see no difference');
    expect(quiet).not.toContain('<details class="confirm">');
    expect(quiet).toContain('action="/admin/changes/chg_1/approve"');
  });

  it('warns that an old sign-in will be asked again', async () => {
    const fake = mounted('owner', one());
    fake.fake.panel = { ...panelFor('owner'), recentAuth: false };
    expect(await (await fake.app.request('/admin/changes/chg_1')).text()).toContain('asked to sign in again');
  });

  it('says why each blocked reason blocks, and offers no approval', async () => {
    for (const [blockedReason, status, words] of [
      ['status', 'applied', 'already decided'],
      ['expired', 'expired', 'has expired'],
      ['second-person', 'pending', 'second person'],
      ['access', 'pending', 'do not have access'],
      [null, 'pending', 'You cannot approve this change.'],
    ] as const) {
      for (const role of ['owner', 'admin', 'member'] as const) {
        const html = await detail({ canApprove: false, canReject: false, blockedReason, status }, role);
        expect(html, `${blockedReason} ${role}`).toContain(words);
        expect(html).not.toContain('/approve"');
        expect(html).not.toContain('/reject"');
      }
    }
  });

  it('keeps Reject for a person who may only reject', async () => {
    const html = await detail({ canApprove: false, blockedReason: 'second-person' });
    expect(html).not.toContain('/approve"');
    expect(html).toContain('action="/admin/changes/chg_1/reject"');
  });

  it('words every status, and offers a decision only while pending, whatever the flags say', async () => {
    const words: Record<Exclude<ChangeStatus, 'pending'>, string> = {
      applying: 'is being sent',
      applied: 'approved and applied',
      failed: 'Nothing was changed',
      unknown: 'Check the current state in the store before repeating it',
      rejected: 'It was rejected',
      expired: 'expired before anybody approved it',
    };
    for (const [status, text] of Object.entries(words) as [ChangeStatus, string][]) {
      const html = await detail({ status, decidedByName: 'Maya Trekker', via: 'page', outcome: 'ok' });
      expect(html, status).toContain(text);
      expect(html).not.toContain('/approve"');
      expect(html).not.toContain('/reject"');
      expect(html).not.toContain('approving puts this');
    }
    expect(await detail({ status: 'failed', outcome: 'LB_CONFLICT' })).toContain('somebody else');
  });

  it('shows what a change leaves as it is in its own table, isolated like the difference', async () => {
    const html = await detail({ unchanged: [{ field: 'actions', value: 'boost "tent\u202e"' }] });
    expect(html).toContain('<caption>Unchanged</caption>');
    expect(html).toContain('<bdi>&quot;tent');
    expect(html).not.toContain('\u202e');
    expect(await detail({ unchanged: [] })).not.toContain('<caption>Unchanged</caption>');
  });

  it('cannot approve a change with no difference to read', async () => {
    const html = await detail({ diff: [] });
    expect(html).toContain('no differences');
    expect(html).not.toContain('/approve"');
  });

  it('goes back to the list when the change is not there', async () => {
    const res = await mounted('member', () => ({ status: 404, body: null })).app.request(
      '/admin/changes/nope',
    );
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('/admin/changes');
  });
});

describe('deciding', () => {
  const flashOf = (res: Response) => /lb_flash=([a-z_]+)/.exec(res.headers.get('set-cookie') ?? '')?.[1];
  const posts = (calls: { method: string; path: string }[]) => calls.filter((c) => c.method === 'POST');

  it('approves and reports each outcome', async () => {
    for (const [status, flash] of [
      ['applied', 'change_applied'],
      ['failed', 'change_failed'],
      ['unknown', 'change_unknown'],
      ['something-new', 'change_unknown'],
    ] as const) {
      const m = mounted('member', one({}, { status: 200, body: { status, outcome: 'x' } }));
      const res = await m.post('/admin/changes/chg_1/approve', { confirm: 'yes' });
      expect(res.headers.get('location')).toBe('/admin/changes/chg_1');
      expect(flashOf(res), status).toBe(flash);
      expect(posts(m.fake.calls).map((c) => c.path)).toEqual(['/admin/v1/changes/chg_1/approve']);
    }
  });

  it('sends nothing for a live change without the confirmation, or without the CSRF token', async () => {
    const m = mounted('owner', one());
    expect((await m.post('/admin/changes/chg_1/approve')).status).toBe(303);
    expect((await m.post('/admin/changes/chg_1/approve', { confirm: 'yes' }, 'wrong')).status).toBe(403);
    expect((await m.post('/admin/changes/chg_1/reject', {}, 'wrong')).status).toBe(403);
    expect(posts(m.fake.calls)).toEqual([]);
  });

  it('asks for a fresh sign-in and comes back to the page', async () => {
    const m = mounted(
      'member',
      one({}, { status: 403, body: { error: { code: 'LB_ADMIN_REAUTH_REQUIRED', message: 'again' } } }),
    );
    const res = await m.post('/admin/changes/chg_1/approve', { confirm: 'yes' });
    expect(res.headers.get('location')).toBe('/auth/reauth?next=%2Fadmin%2Fchanges%2Fchg_1');
  });

  it('never says nothing changed after an approval that got no clear answer', async () => {
    for (const [status, flash] of [
      [403, 'not_allowed'],
      [409, 'change_conflict'],
      [429, 'change_limited'],
      [500, 'change_unknown'],
      [503, 'change_unknown'],
    ] as const) {
      const m = mounted('member', one({}, { status, body: null }));
      expect(flashOf(await m.post('/admin/changes/chg_1/approve', { confirm: 'yes' })), `${status}`).toBe(
        flash,
      );
    }
    const broken = mounted('member', (method) => {
      if (method !== 'GET') throw new Error('lost');
      return { status: 200, body: CHANGE };
    });
    expect(flashOf(await broken.post('/admin/changes/chg_1/approve', { confirm: 'yes' }))).toBe(
      'change_unknown',
    );
  });

  it('rejects', async () => {
    const m = mounted('member', one({}, { status: 200, body: { ...CHANGE, status: 'rejected' } }));
    expect(flashOf(await m.post('/admin/changes/chg_1/reject'))).toBe('change_rejected');
    expect(posts(m.fake.calls).map((c) => c.path)).toEqual(['/admin/v1/changes/chg_1/reject']);
  });
});

describe('the write switches', () => {
  const workspace = {
    id: 'ws_1',
    name: 'base-camp',
    mode: 'stored',
    groups: ['core', 'writes'],
    tools: null,
    callBudget: 10,
    dailyQuota: null,
    defaultScope: null,
    disabled: false,
    scopes: ['summit'],
    writePolicy: 'second-person',
  };
  const workspaces =
    (mode = 'stored'): Answers =>
    (_m, path) =>
      path === '/admin/v1/workspaces/ws_1' ? { status: 200, body: { ...workspace, mode } } : undefined;

  it('gives the write policy and the writes group to owners only', async () => {
    const owner = await (await mounted('owner', workspaces()).app.request('/admin/workspaces/ws_1')).text();
    expect(owner).toContain('name="writePolicy"');
    expect(owner).toContain('<option value="second-person" selected="">');
    expect(owner).toContain('id="groups-writes"');
    expect(owner).toContain('can propose and approve changes');
    const admin = await (await mounted('admin', workspaces()).app.request('/admin/workspaces/ws_1')).text();
    expect(admin).not.toContain('name="writePolicy"');
    expect(admin).not.toContain('id="groups-writes"');
    expect(admin).toContain('<input type="hidden" name="groups" value="writes"');
    expect(admin).toContain('A second person approves');
    const passThrough = await (
      await mounted('owner', workspaces('pass-through')).app.request('/admin/workspaces/ws_1')
    ).text();
    expect(passThrough).not.toContain('name="writePolicy"');
    const members = await mounted('member', workspaces()).app.request('/admin/workspaces/ws_1');
    expect(members.status).toBe(403);
  });

  it('is off by default and saved with the settings', async () => {
    const off = mounted('owner', (_m, path) =>
      path === '/admin/v1/workspaces/ws_1'
        ? { status: 200, body: { ...workspace, writePolicy: undefined } }
        : undefined,
    );
    expect(await (await off.app.request('/admin/workspaces/ws_1')).text()).toContain(
      '<option value="off" selected="">',
    );
    await off.post('/admin/workspaces/ws_1', { writePolicy: 'requester', groups: ['core'] });
    expect(off.fake.calls.at(-1)?.body).toMatchObject({ writePolicy: 'requester' });
  });

  const scopes =
    (adminCredentialId: string | null, adminWrites: boolean): Answers =>
    (_m, path) =>
      path === '/admin/v1/scopes/sc_1'
        ? {
            status: 200,
            body: {
              id: 'sc_1',
              name: 'summit',
              config: { api: 'search' },
              credentialId: null,
              adminCredentialId,
              adminWrites,
              updatedAt: 0,
            },
          }
        : undefined;
  const scopePage = async (role: PanelRole, key: string | null, on = false) =>
    (await mounted(role, scopes(key, on)).app.request('/admin/scopes/sc_1')).text();

  it('allows writes on a scope only for an owner and only with an admin key pair', async () => {
    expect(await scopePage('owner', 'cred_a')).toContain('name="adminWrites"');
    expect(await scopePage('owner', null)).not.toContain('name="adminWrites"');
    const admin = await scopePage('admin', 'cred_a', true);
    expect(admin).not.toContain('name="adminWrites"');
    expect(admin).toContain('<dd>allowed</dd>');
  });

  it('sends only the switch', async () => {
    const m = mounted('owner', scopes('cred_a', false));
    await m.post('/admin/scopes/sc_1/writes', { adminWrites: '1' });
    expect(m.fake.calls.at(-1)).toEqual({
      method: 'PATCH',
      path: '/admin/v1/scopes/sc_1',
      body: { adminWrites: true },
    });
    await m.post('/admin/scopes/sc_1/writes');
    expect(m.fake.calls.at(-1)?.body).toEqual({ adminWrites: false });
  });
});

describe('a grant', () => {
  const answers =
    (workspaceGroups: string[]): Answers =>
    (_m, path) => {
      if (path === '/admin/v1/grants/g_1')
        return {
          status: 200,
          body: { id: 'g_1', workspaceId: 'ws_1', userId: 'u_2', scopes: null, groups: null, tools: null },
        };
      if (path === '/admin/v1/workspaces/ws_1')
        return {
          status: 200,
          body: { id: 'ws_1', name: 'base-camp', mode: 'stored', groups: workspaceGroups, scopes: [] },
        };
      return { status: 200, body: { name: 'Theo' } };
    };
  const grantPage = async (role: PanelRole, groups: string[]) =>
    (await mounted(role, answers(groups)).app.request('/admin/grants/g_1')).text();

  it('offers writes to an owner only, and only where the workspace has it', async () => {
    const owner = await grantPage('owner', ['core', 'writes']);
    expect(owner).toContain('id="groups-writes"');
    expect(owner).toContain('except admin and writes, which are never implied');
    expect(await grantPage('owner', ['core'])).not.toContain('id="groups-writes"');
    expect(await grantPage('admin', ['core', 'writes'])).not.toContain('id="groups-writes"');
  });
});
