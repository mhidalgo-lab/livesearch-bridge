// SPDX-License-Identifier: Apache-2.0
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { createAdminUi } from '../src/app.ts';
import { snippetsFor, TOKEN_PLACEHOLDER } from '../src/snippets.ts';
import { fakeDeps, HOSTILE } from './fake-deps.ts';
import { pageProblems } from './scan.ts';

const TOKEN = 'lbt_abcdefgh_SECRETSECRETSECRETSECRETSECRET';

interface Calls {
  method: string;
  path: string;
  body: unknown;
}

function setup(over: { answers?: Record<string, { status: number; body: unknown }> } = {}) {
  const fake = fakeDeps('member');
  const calls: Calls[] = [];
  const grants = [
    {
      workspace: 'shop',
      mode: 'stored',
      available: true,
      groups: ['core', 'search'],
      tools: ['whoami'],
      callBudget: 8,
      dailyQuota: null,
      scopes: ['main'],
      defaultScope: 'main',
      memberScopes: true,
      personalScopes: ['mine'],
      skippedPersonal: ['main'],
    },
    {
      workspace: 'open',
      mode: 'pass-through',
      available: true,
      groups: ['core'],
      tools: [],
      callBudget: 4,
      dailyQuota: null,
      scopes: [],
      defaultScope: null,
      memberScopes: false,
      personalScopes: [],
      skippedPersonal: [],
    },
    {
      ...{ workspace: 'off', mode: 'stored', available: false },
      groups: [],
      tools: [],
      scopes: [],
      personalScopes: [],
      skippedPersonal: [],
      memberScopes: false,
      callBudget: null,
      dailyQuota: null,
      defaultScope: null,
    },
  ];
  const answers: Record<string, { status: number; body: unknown }> = {
    'GET /admin/v1/me/grants': { status: 200, body: { items: grants } },
    'GET /admin/v1/me/tokens': {
      status: 200,
      body: {
        items: [
          {
            id: 't1',
            name: HOSTILE,
            scope: 'mcp',
            prefix: 'abcdefgh',
            createdAt: 1,
            expiresAt: 4_000_000_000_000,
            lastUsedAt: null,
            revokedAt: null,
          },
        ],
      },
    },
    'GET /admin/v1/me/scopes': {
      status: 200,
      body: {
        items: [
          {
            id: 's1',
            name: 'mine',
            config: { api: 'search', environment: 'production', environmentId: HOSTILE },
            hint: '…wxyz',
            status: 'ok',
            statusCode: null,
            checkedAt: 5,
          },
        ],
      },
    },
    'GET /admin/v1/me/sessions?limit=50': {
      status: 200,
      body: {
        items: [
          { id: 'x1', provider: 'github', createdAt: 1, lastSeenAt: 2, expiresAt: 3, current: true },
          { id: 'x2', provider: 'google', createdAt: 1, lastSeenAt: 2, expiresAt: 3, current: false },
        ],
      },
    },
    'POST /admin/v1/me/tokens': { status: 201, body: { id: 't9', token: TOKEN } },
    ...over.answers,
  };
  const deps = {
    ...fake.deps,
    api: async (_c: unknown, method: string, path: string, body?: unknown) => {
      calls.push({ method, path, body });
      return answers[`${method} ${path}`] ?? { status: 404, body: null };
    },
  };
  const app = new Hono();
  app.route('/admin', createAdminUi(deps as never));
  return { app, calls, fake };
}

const post = (app: Hono, path: string, fields: Record<string, string>, csrf = 'csrf-token-1') =>
  app.request(path, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ _csrf: csrf, ...fields }).toString(),
  });

describe('My access', () => {
  it('shows the person their workspaces, tokens, personal scopes and sessions, escaped', async () => {
    const { app } = setup();
    const res = await app.request('/admin/me');
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(pageProblems(html)).toEqual([]);
    for (const text of ['My workspaces', 'My devices and tokens', 'My personal scopes', 'My sessions']) {
      expect(html).toContain(text);
    }
    expect(html).toContain('shop');
    expect(html).toContain('not available');
    expect(html).toContain('a workspace scope has the same name: main');
    expect(html).toContain('…wxyz');
    expect(html).toContain('this browser');
    expect(html).not.toContain('<script>alert');
    expect(html).toContain('Add a personal scope');
  });

  it('is open to every role and offers no personal scope form where none is allowed', async () => {
    const { app } = setup({
      answers: {
        'GET /admin/v1/me/grants': { status: 200, body: { items: [] } },
        'GET /admin/v1/me/scopes': { status: 200, body: { items: [] } },
      },
    });
    const html = await (await app.request('/admin/me')).text();
    expect(html).toContain('None of your workspaces allows personal scopes');
    expect(html).not.toContain('Add a personal scope');
    expect(html).toContain('You have no access to any workspace yet');
  });

  it('survives a failing API with a message, not a crash', async () => {
    const { app } = setup({
      answers: {
        'GET /admin/v1/me/tokens': { status: 500, body: { error: { code: 'x', message: HOSTILE } } },
      },
    });
    const html = await (await app.request('/admin/me')).text();
    expect(html).toContain('Your tokens could not be loaded');
    expect(html).not.toContain('<script>alert');
  });

  it('creating a token shows it once in the response and in no URL', async () => {
    const { app, calls } = setup();
    const res = await post(app, '/admin/me/tokens', { name: 'laptop', days: '30' });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toContain('no-store');
    expect(res.headers.get('location')).toBeNull();
    expect(res.headers.get('set-cookie') ?? '').not.toContain('SECRET');
    expect(await res.text()).toContain(TOKEN);
    expect(calls.find((c) => c.method === 'POST')).toEqual({
      method: 'POST',
      path: '/admin/v1/me/tokens',
      body: { name: 'laptop', expiresInDays: 30 },
    });
    // the list page never shows it
    expect(await (await app.request('/admin/me')).text()).not.toContain(TOKEN);
  });

  it('a refused token (reauth) redirects to sign-in again without showing anything', async () => {
    const { app } = setup({
      answers: {
        'POST /admin/v1/me/tokens': {
          status: 403,
          body: { error: { code: 'LB_ADMIN_REAUTH_REQUIRED', message: 'x' } },
        },
      },
    });
    const res = await post(app, '/admin/me/tokens', { name: 'laptop' });
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toContain('/auth/reauth?next=%2Fadmin%2Fme');
  });

  it('rejects a form without the CSRF token', async () => {
    const { app, calls } = setup();
    const res = await post(app, '/admin/me/tokens', { name: 'laptop' }, 'wrong');
    expect(res.status).toBe(403);
    expect(calls.filter((c) => c.method !== 'GET')).toEqual([]);
  });

  it('creates a personal scope through the API without echoing the key, and shows field errors', async () => {
    const { app, calls } = setup({
      answers: {
        'POST /admin/v1/me/scopes': {
          status: 400,
          body: { error: { code: 'LB_INPUT_INVALID', message: 'Invalid body: name: must be lowercase.' } },
        },
      },
    });
    const res = await post(app, '/admin/me/scopes', {
      name: 'Bad Name',
      api: 'search',
      environment: 'production',
      environmentId: 'env-12345678',
      websiteCode: '',
      key: 'lb-key-should-not-come-back',
    });
    expect(res.status).toBe(400);
    const html = await res.text();
    expect(html).toContain('must be lowercase');
    expect(html).not.toContain('lb-key-should-not-come-back');
    expect(calls.find((c) => c.method === 'POST')?.body).toEqual({
      name: 'Bad Name',
      config: { api: 'search', environment: 'production', environmentId: 'env-12345678' },
      key: 'lb-key-should-not-come-back',
    });
  });

  it('revokes a token and ends a session by id, percent-encoded', async () => {
    const { app, calls } = setup({
      answers: {
        'DELETE /admin/v1/me/tokens/a%2Fb': { status: 204, body: undefined },
        'DELETE /admin/v1/me/sessions/x2': { status: 204, body: undefined },
      },
    });
    expect((await post(app, '/admin/me/tokens/a%2Fb/revoke', {})).status).toBe(303);
    expect((await post(app, '/admin/me/sessions/x2/revoke', {})).status).toBe(303);
    expect(calls.filter((c) => c.method === 'DELETE').map((c) => c.path)).toEqual([
      '/admin/v1/me/tokens/a%2Fb',
      '/admin/v1/me/sessions/x2',
    ]);
  });

  it('the scope page shows state, config, key replacement and a confirmed delete', async () => {
    const { app, calls } = setup({
      answers: { 'DELETE /admin/v1/me/scopes/s1': { status: 204, body: undefined } },
    });
    const html = await (await app.request('/admin/me/scopes/s1')).text();
    expect(pageProblems(html)).toEqual([]);
    expect(html).toContain('Replace the key');
    expect(html).toContain('works');
    expect(html).not.toContain('<script>alert');
    expect((await app.request('/admin/me/scopes/other')).status).toBe(303);
    // without confirm nothing is deleted
    await post(app, '/admin/me/scopes/s1/delete', {});
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
    const done = await post(app, '/admin/me/scopes/s1/delete', { confirm: 'yes' });
    expect(done.headers.get('location')).toBe('/admin/me');
  });
});

describe('Connect', () => {
  it('lists the available workspaces, shows the MCP URL and every client with a placeholder', async () => {
    const { app, calls } = setup();
    const res = await app.request('/admin/connect?workspace=shop');
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(pageProblems(html)).toEqual([]);
    expect(html).toContain('https://bridge.example.test/mcp/shop');
    for (const label of ['Claude Code', 'Claude Desktop', 'VS Code', 'Cursor', 'Windsurf', 'Other clients']) {
      expect(html).toContain(label);
    }
    expect(html).toContain(TOKEN_PLACEHOLDER);
    expect(html).toContain('claude mcp add --transport http');
    expect(html).not.toContain('>off<'); // an unavailable workspace is not offered
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
  });

  it('an unknown workspace falls back to the first; a pass-through one asks for the key headers', async () => {
    const { app } = setup();
    expect(await (await app.request('/admin/connect?workspace=nope')).text()).toContain('/mcp/shop');
    const html = await (await app.request('/admin/connect?workspace=open')).text();
    expect(html).toContain('LB-Api-Key');
  });

  it('creating a token renders the snippets with it once, no-store, and never in a URL', async () => {
    const { app, calls } = setup();
    const res = await post(app, '/admin/connect/token', { workspace: 'shop', days: '30' });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toContain('no-store');
    expect(res.headers.get('location')).toBeNull();
    const html = await res.text();
    expect(pageProblems(html)).toEqual([]);
    expect(html).toContain(`Bearer ${TOKEN}`);
    expect(html).not.toContain(TOKEN_PLACEHOLDER);
    const created = calls.find((c) => c.method === 'POST');
    expect(created?.path).toBe('/admin/v1/me/tokens');
    expect((created?.body as { name: string } | undefined)?.name).toMatch(/^Connect shop \d{4}-\d{2}-\d{2}$/);
    // the next visit shows the placeholder again
    const again = await (await app.request('/admin/connect?workspace=shop')).text();
    expect(again).not.toContain(TOKEN);
    expect(again).toContain(TOKEN_PLACEHOLDER);
  });

  it('refuses to make a token for a workspace the person does not have', async () => {
    const { app, calls } = setup();
    const res = await post(app, '/admin/connect/token', { workspace: 'off' });
    expect(res.status).toBe(303);
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
  });

  it('with no workspace says so', async () => {
    const { app } = setup({
      answers: { 'GET /admin/v1/me/grants': { status: 200, body: { items: [] } } },
    });
    expect(await (await app.request('/admin/connect')).text()).toContain('no workspace to connect to');
  });
});

describe('snippets', () => {
  const input = { url: 'https://bridge.example.test/mcp/shop', workspace: 'shop' };

  it('put the token in every format that carries it and a placeholder otherwise', () => {
    const withToken = snippetsFor({ ...input, token: TOKEN });
    expect(withToken.map((s) => s.client)).toEqual([
      'claude-code',
      'claude-desktop',
      'vscode',
      'cursor',
      'windsurf',
      'generic',
    ]);
    for (const s of withToken) {
      if (s.client === 'vscode') {
        // VS Code asks for the token itself: the file never holds it
        expect(s.code).not.toContain(TOKEN);
        expect(s.code).toContain('${input:livesearch-token}');
      } else {
        expect(s.code, s.client).toContain(TOKEN);
      }
    }
    for (const s of snippetsFor(input)) expect(s.code).not.toContain('lbt_');
  });

  it('are valid JSON where they claim to be', () => {
    for (const s of snippetsFor({ ...input, token: TOKEN, passThrough: true })) {
      if (s.client === 'claude-code') continue;
      expect(() => JSON.parse(s.code), s.client).not.toThrow();
    }
  });

  it('use the documented shapes', () => {
    const by = Object.fromEntries(snippetsFor({ ...input, token: TOKEN }).map((s) => [s.client, s]));
    expect(by['claude-code']?.code).toBe(
      `claude mcp add --transport http \\\n  livesearch-shop \\\n  https://bridge.example.test/mcp/shop \\\n  --header "Authorization: Bearer ${TOKEN}"`,
    );
    expect(JSON.parse(by['vscode']?.code ?? '{}').servers['livesearch-shop'].type).toBe('http');
    expect(JSON.parse(by['cursor']?.code ?? '{}').mcpServers['livesearch-shop'].url).toBe(input.url);
    const desktop = JSON.parse(by['claude-desktop']?.code ?? '{}').mcpServers['livesearch-shop'];
    expect(desktop.command).toBe('npx');
    expect(desktop.args).toEqual(['mcp-remote', input.url, '--header', 'Authorization:${LB_HEADER_1}']);
    expect(desktop.env).toEqual({ LB_HEADER_1: `Bearer ${TOKEN}` });
  });
});
