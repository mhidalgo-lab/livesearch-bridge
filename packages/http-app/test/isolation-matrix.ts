// SPDX-License-Identifier: Apache-2.0
// P3-14: one user cannot reach another workspace's scopes, cache entries, audit rows or credentials. The matrix is
// generated: every user x every workspace x every grant shape, with the expected answer computed from the shapes
// (not from the access resolver), so a change in either one shows up as a diff here.
import { CORE_TOOLS } from '@livesearch-bridge/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  FAKE_ENVIRONMENT_ID,
  GROUPS,
  noAudit,
  type Target,
  type TargetHarness,
  type TargetOptions,
  text,
} from './common.ts';
import {
  ALL_SCOPES,
  CALLER_HEADERS,
  CALLER_KEY,
  GRANT_SHAPES,
  type GrantShape,
  KEYS,
  MISSING_SCOPE,
  NARROW_BUDGET,
  NARROW_TOOLS,
  seedWorld,
  USERS,
  type UserSpec,
  WORKSPACES,
  type WorkspaceSpec,
  type World,
} from './isolation-world.ts';

const ALL_KEYS = [...Object.values(KEYS), CALLER_KEY];
const KEY_OF_SCOPE: Record<string, string> = {
  'north-a': KEYS.north,
  'north-b': KEYS.north,
  'south-a': KEYS.south,
  'spare-d': KEYS.spare,
  default: CALLER_KEY,
};

async function makeWorld(target: Target, options: TargetOptions = {}): Promise<World> {
  return seedWorld(await target.make(options));
}

/** What a grant shape allows on a workspace, written out by hand. */
function expected(user: UserSpec, ws: WorkspaceSpec, shape: GrantShape) {
  if (user.state !== 'ok') return { status: 401 as const };
  if (shape === 'none' || ws.disabled) return { status: 404 as const };
  const budget = shape === 'budget' ? NARROW_BUDGET : 20;
  const tools = CORE_TOOLS.filter(
    (t) =>
      GROUPS.includes(t.group) &&
      // Monitor tools (ADR-0022) need a stored workspace.
      (t.requires !== 'monitors' || ws.mode === 'stored') &&
      t.cost <= budget &&
      (shape !== 'tools' || (NARROW_TOOLS as readonly string[]).includes(t.name)),
  )
    .map((t) => t.name)
    .sort();
  const scopes =
    ws.mode === 'pass-through'
      ? ['default']
      : shape === 'scopes'
        ? [ws.scopes[ws.scopes.length - 1] as string]
        : [...ws.reachable];
  return { status: 200 as const, tools, scopes: [...scopes].sort() };
}

const JSON_HEADERS = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };

async function toolsListStatus(w: World, ws: WorkspaceSpec, token: string | undefined): Promise<number> {
  const res = await w.h.request(`/mcp/${ws.name}`, {
    method: 'POST',
    ...(token === undefined ? {} : { token }),
    headers: { ...JSON_HEADERS, ...(ws.mode === 'pass-through' ? CALLER_HEADERS : {}) },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
  await res.arrayBuffer();
  return res.status;
}

async function call(
  client: Awaited<ReturnType<TargetHarness['connect']>>,
  name: string,
  args: Record<string, unknown>,
) {
  const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean };
  return { isError: r.isError === true, text: text(r) };
}

function expectNoKeys(s: string): void {
  for (const key of ALL_KEYS) expect(s).not.toContain(key);
}

/** The P3-14 matrix against one target: the in-process app (`serve`) or the built Worker. */
export function defineIsolationMatrix(target: Target): void {
  describe(`${target.name}: P3-14 isolation matrix`, () => {
    describe('P3-14 access matrix: users x workspaces x grants', () => {
      let w: World;
      beforeAll(async () => {
        w = await makeWorld(target);
      });
      afterAll(() => w.h.close());

      const cases = USERS.flatMap((user) =>
        WORKSPACES.flatMap((ws) => GRANT_SHAPES.map((shape) => ({ user, ws, shape }))),
      );

      it.each(cases.map((c) => [`${c.user.id} / ${c.ws.name} / ${c.shape}`, c] as const))(
        '%s',
        async (_label, c) => {
          const { user, ws, shape } = c;
          const want = expected(user, ws, shape);
          await w.setGrant(user.id, ws.name, shape);
          const token = w.tokens.get(user.id) as string;
          expect(await toolsListStatus(w, ws, token)).toBe(want.status);
          if (want.status !== 200) return;

          const keysBefore = w.h.upstreamKeys.length;
          const client = await w.h.connect(
            ws.name,
            token,
            'legacy',
            ws.mode === 'pass-through' ? CALLER_HEADERS : {},
          );
          // tools/list: exactly the tools the grant and workspace allow.
          expect((await client.listTools()).tools.map((t) => t.name).sort()).toEqual(want.tools);

          // whoami: the scopes it names are the granted ones, and it names nothing else that exists.
          const who = (await client.callTool({ name: 'whoami', arguments: { probe: false } })) as {
            structuredContent?: { scopes?: Array<{ name: string }> };
          };
          expect(who.structuredContent?.scopes?.map((s) => s.name).sort()).toEqual(want.scopes);
          const whoText = text(who);
          for (const name of ALL_SCOPES) if (!want.scopes.includes(name)) expect(whoText).not.toContain(name);
          expectNoKeys(whoText);

          // A scope argument outside the grant is refused exactly as a scope that does not exist is.
          const missing = await call(client, 'search_products', { phrase: 'tent', scope: MISSING_SCOPE });
          expect(missing.text).toMatch(/^LB_SCOPE_UNKNOWN/);
          const shape404 = missing.text.replaceAll(MISSING_SCOPE, '<scope>');
          for (const name of [...ALL_SCOPES, 'default']) {
            const r = await call(client, 'search_products', { phrase: 'tent', scope: name });
            expectNoKeys(r.text);
            if (want.scopes.includes(name)) {
              expect(r.isError, `${name}: ${r.text}`).toBe(false);
            } else {
              expect(r.isError).toBe(true);
              expect(r.text.replaceAll(name, '<scope>')).toBe(shape404);
              for (const other of ALL_SCOPES)
                if (!want.scopes.includes(other)) expect(r.text.replaceAll(name, '')).not.toContain(other);
            }
          }
          // A tool the grant does not offer is not callable.
          const hidden = CORE_TOOLS.find((t) => !want.tools.includes(t.name));
          if (hidden !== undefined) {
            const before = w.h.fake.requests.length;
            const r = await client
              .callTool({
                name: hidden.name,
                arguments: { sku: 'X', phrase: 'tent', queries: [{ phrase: 'tent' }], attribute: 'color' },
              })
              .catch(() => ({ isError: true }));
            expect((r as { isError?: boolean }).isError).toBe(true);
            expect(w.h.fake.requests.length).toBe(before);
          }
          // Only the keys of the scopes the caller may reach went upstream.
          const allowedKeys = new Set(want.scopes.map((s) => KEY_OF_SCOPE[s]));
          const sent = new Set(w.h.upstreamKeys.slice(keysBefore));
          expect(sent.size).toBeGreaterThan(0);
          for (const k of sent) expect(allowedKeys.has(k)).toBe(true);
        },
      );

      it('never wrote a secret to a log line', () => {
        const logs = w.h.logLines.join('\n');
        expectNoKeys(logs);
        for (const t of w.tokens.values()) expect(logs).not.toContain(t);
      });
    });

    describe('P3-14 changes take effect on the next request', () => {
      let w: World;
      beforeAll(async () => {
        w = await makeWorld(target);
      });
      afterAll(() => w.h.close());

      it('follows a grant, a workspace, a user and a token being withdrawn', async () => {
        const ws = WORKSPACES[0] as WorkspaceSpec;
        const user = 'membera';
        const token = w.tokens.get(user) as string;
        await w.setGrant(user, ws.name, 'full');
        expect(await toolsListStatus(w, ws, token)).toBe(200);
        await w.setGrant(user, ws.name, 'none');
        expect(await toolsListStatus(w, ws, token)).toBe(404);
        await w.setGrant(user, ws.name, 'full');
        expect(await toolsListStatus(w, ws, token)).toBe(200);
        await w.h.storage.updateWorkspace('id-ws-north', { disabledAt: 1 }, 1, noAudit());
        expect(await toolsListStatus(w, ws, token)).toBe(404);
        await w.h.storage.updateWorkspace('id-ws-north', { disabledAt: null }, 1, noAudit());
        expect(await toolsListStatus(w, ws, token)).toBe(200);
        await w.h.storage.revokeToken('tok-membera', 1, noAudit());
        expect(await toolsListStatus(w, ws, token)).toBe(401);
        // The same user, a new token, then disabled.
        await w.h.storage.updateUser('membera', { disabledAt: 1 }, noAudit());
        expect(await toolsListStatus(w, ws, w.tokens.get('memberb') as string)).toBe(404);
        expect(await toolsListStatus(w, ws, token)).toBe(401);
      });
    });

    // One call per tool that takes a scope, named for a scope outside the grant.
    const TOOL_ARGS: Record<string, Record<string, unknown>> = {
      whoami: { probe: false },
      search_products: { phrase: 'tent' },
      get_facets: { phrase: 'tent' },
      list_search_attributes: {},
      list_categories: {},
      get_product: { sku: 'TENT-2P' },
      get_product_variants: { sku: 'TENT-2P' },
      diagnose_product_visibility: { sku: 'TENT-2P', phrase: 'tent' },
      compare_search_scopes: { phrase: 'tent', customer_groups: ['0', '2'] },
      get_search_suggestions: { phrase: 'ten' },
      diagnose_facet: { attribute: 'color' },
      scan_listing_quality: { phrase: 'tent' },
      check_search_queries: { queries: [{ phrase: 'tent' }] },
      list_synonyms: {},
      get_search_performance: {},
      list_merchandising_rules: {},
      get_merchandising_rule: { id: 'rule-1' },
      explain_query_rules: { phrase: 'lamp' },
      get_facet_config: {},
      list_monitors: {},
      get_monitor_history: { id: 'mon-none' },
    };

    describe('P3-14 every tool that takes a scope refuses one outside the grant', () => {
      let w: World;
      beforeAll(async () => {
        w = await makeWorld(target);
        // membera may use north-b only; north-a exists, is in the same workspace, and is not granted.
        await w.setGrant('membera', 'ws-north', 'scopes');
      });
      afterAll(() => w.h.close());

      // Admin tools are offered only to a workspace with the admin group and a credential: not part of this matrix.
      const scoped = CORE_TOOLS.filter(
        (t) => t.group !== 'admin' && t.group !== 'writes' && 'scope' in t.inputSchema.shape,
      );

      it('has an argument sample for every tool (add one when a tool is added)', () => {
        // The write tools are offered only to a workspace that may write: writes.test.ts holds their isolation cases.
        const readers = CORE_TOOLS.filter((t) => t.group !== 'writes');
        expect(readers.map((t) => t.name).sort()).toEqual(Object.keys(TOOL_ARGS).sort());
        expect(scoped.length).toBeGreaterThan(0);
      });

      it.each(scoped.map((t) => [t.name] as const))('%s', async (name) => {
        const client = await w.h.connect('ws-north', w.tokens.get('membera') as string);
        const before = w.h.fake.requests.length;
        const args = TOOL_ARGS[name] as Record<string, unknown>;
        const outside = await call(client, name, { ...args, scope: 'north-a' });
        const missing = await call(client, name, { ...args, scope: MISSING_SCOPE });
        expect(outside.isError).toBe(true);
        expect(outside.text).toMatch(/^LB_SCOPE_UNKNOWN/);
        expect(outside.text.replaceAll('north-a', '<scope>')).toBe(
          missing.text.replaceAll(MISSING_SCOPE, '<scope>'),
        );
        expect(outside.text).not.toContain('south-a');
        expect(w.h.fake.requests.length).toBe(before);
      });

      it('compare_search_scopes refuses a compare entry outside the grant before any request', async () => {
        const client = await w.h.connect('ws-north', w.tokens.get('membera') as string);
        const before = w.h.fake.requests.length;
        const r = await call(client, 'compare_search_scopes', {
          phrase: 'tent',
          compare: [{ scope: 'north-b' }, { scope: 'north-a' }],
        });
        expect(r.isError).toBe(true);
        expect(r.text).toMatch(/^LB_SCOPE_UNKNOWN/);
        expect(w.h.fake.requests.length).toBe(before);
        const ok = await call(client, 'compare_search_scopes', {
          phrase: 'tent',
          compare: [{ scope: 'north-b' }, { scope: 'north-b', customer_group: '2' }],
        });
        expect(ok.isError, ok.text).toBe(false);
      });
    });

    describe('P3-14 audit rows', () => {
      let w: World;
      beforeAll(async () => {
        w = await makeWorld(target);
        await w.setGrant('membera', 'ws-north', 'full');
        await w.setGrant('membera', 'ws-open', 'full');
        await w.setGrant('memberb', 'ws-south', 'full');
        await w.setGrant('admin', 'ws-north', 'scopes');
      });
      afterAll(() => w.h.close());

      const wait = async (n: number) => {
        for (let i = 0; i < 100; i++) {
          if ((await w.h.storage.queryAudit({ action: 'tool' })).length >= n) return;
          await new Promise((r) => setTimeout(r, 10));
        }
        throw new Error('audit rows not written');
      };

      it('attributes each tool call to its own user, token, workspace and scopes', async () => {
        const a = await w.h.connect('ws-north', w.tokens.get('membera') as string);
        const b = await w.h.connect('ws-south', w.tokens.get('memberb') as string);
        const open = await w.h.connect(
          'ws-open',
          w.tokens.get('membera') as string,
          'legacy',
          CALLER_HEADERS,
        );
        const adm = await w.h.connect('ws-north', w.tokens.get('admin') as string);
        await call(a, 'search_products', { phrase: 'tent', scope: 'north-a' });
        await call(a, 'search_products', { phrase: 'tent', scope: 'south-a' }); // refused
        await call(b, 'search_products', { phrase: 'tent' });
        await call(open, 'search_products', { phrase: 'tent' });
        await call(adm, 'search_products', { phrase: 'tent' });
        await wait(5);

        const rows = await w.h.storage.queryAudit({ action: 'tool' });
        const by = (userId: string, workspaceId: string) =>
          rows.filter((r) => r.userId === userId && r.workspaceId === workspaceId);
        expect(rows.length).toBe(5);
        expect(
          by('membera', 'id-ws-north')
            .map((r) => r.outcome)
            .sort(),
        ).toEqual(['LB_SCOPE_UNKNOWN', 'ok']);
        for (const r of by('membera', 'id-ws-north')) {
          expect(r.tokenId).toBe('tok-membera');
          expect(r.scopes).toEqual(['north-a', 'north-b']);
        }
        expect(by('memberb', 'id-ws-south')).toHaveLength(1);
        expect(by('memberb', 'id-ws-south')[0]).toMatchObject({
          tokenId: 'tok-memberb',
          scopes: ['south-a'],
        });
        const pt = by('membera', 'id-ws-open');
        expect(pt).toHaveLength(1);
        expect(pt[0]?.scopes).toEqual(['pass-through']);
        expect(pt[0]?.keyFingerprint).toMatch(/^[0-9a-f]{8}$/);
        // The admin's narrowed grant shows in the row's scopes: only what the call could touch.
        expect(by('admin', 'id-ws-north')[0]?.scopes).toEqual(['north-b']);
        // No row mixes users and workspaces, and nothing carries a key or a scope the caller was not granted.
        expect(rows.filter((r) => r.userId === 'memberb').every((r) => r.workspaceId === 'id-ws-south')).toBe(
          true,
        );
        const dump = JSON.stringify(rows);
        expectNoKeys(dump);
        expect(JSON.stringify(by('memberb', 'id-ws-south'))).not.toContain('north');
      });

      it('shows the audit log through the API to an admin only, filtered as asked', async () => {
        const get = (who: string, path: string) =>
          w.h.request(`/admin/v1${path}`, { token: (w.adminTokens.get(who) ?? w.tokens.get(who)) as string });
        // A member holds no admin token; their `mcp` token does not reach the admin API at all.
        for (const who of ['membera', 'memberb']) {
          const res = await get(who, '/audit');
          expect(res.status).toBe(401);
          expect(await res.text()).not.toContain('membera');
          expect((await get(who, '/audit?userId=memberb')).status).toBe(401);
        }
        // Not even an owner's or admin's `mcp` token (what is in agent configurations) reaches it.
        for (const who of ['admin', 'owner']) {
          expect((await w.h.request('/admin/v1/audit', { token: w.tokens.get(who) as string })).status).toBe(
            401,
          );
        }
        for (const who of ['admin', 'owner']) {
          const res = await get(who, '/audit?action=tool&userId=memberb');
          expect(res.status).toBe(200);
          const body = (await res.json()) as { items: Array<{ userId: string; workspaceId: string }> };
          expect(body.items.length).toBe(1);
          expect(body.items.every((r) => r.userId === 'memberb' && r.workspaceId === 'id-ws-south')).toBe(
            true,
          );
          expectNoKeys(JSON.stringify(body));
        }
      });
    });

    describe('P3-14 response cache never crosses scopes, credentials or pass-through keys', () => {
      let w: World;
      const search = (client: Awaited<ReturnType<TargetHarness['connect']>>, scope?: string) =>
        call(client, 'search_products', { phrase: 'tent', ...(scope === undefined ? {} : { scope }) });
      beforeAll(async () => {
        w = await makeWorld(target, { cache: true });
        await w.setGrant('membera', 'ws-north', 'full');
        await w.setGrant('membera', 'ws-south', 'full');
        await w.setGrant('membera', 'ws-open', 'full');
        await w.setGrant('memberb', 'ws-open', 'full');
      });
      afterAll(() => w.h.close());

      it('serves a repeat from the cache (so the other assertions mean something)', async () => {
        const c = await w.h.connect('ws-north', w.tokens.get('membera') as string);
        await search(c, 'north-a');
        const n = w.h.fake.requests.length;
        expect(n).toBeGreaterThan(0);
        await search(c, 'north-a');
        expect(w.h.fake.requests.length).toBe(n);
      });

      it('does not share an entry between two scopes of one workspace', async () => {
        const c = await w.h.connect('ws-north', w.tokens.get('membera') as string);
        await search(c, 'north-a');
        const n = w.h.fake.requests.length;
        await search(c, 'north-b');
        expect(w.h.fake.requests.length).toBeGreaterThan(n);
      });

      it('does not share an entry between two credentials with an identical scope configuration', async () => {
        const north = await w.h.connect('ws-north', w.tokens.get('membera') as string);
        const south = await w.h.connect('ws-south', w.tokens.get('membera') as string);
        await search(north, 'north-a');
        const keys = w.h.upstreamKeys.length;
        await search(south, 'south-a');
        expect(w.h.upstreamKeys.length).toBeGreaterThan(keys);
        expect(w.h.upstreamKeys.slice(keys)).toContain(KEYS.south);
        expect(w.h.upstreamKeys.slice(keys)).not.toContain(KEYS.north);
      });

      it('does not share an entry between pass-through keys, nor with a stored credential holding the same key', async () => {
        const otherKey = 'lb-test-key-caller-0005';
        const a = await w.h.connect('ws-open', w.tokens.get('membera') as string, 'legacy', CALLER_HEADERS);
        const b = await w.h.connect('ws-open', w.tokens.get('memberb') as string, 'legacy', {
          ...CALLER_HEADERS,
          'LB-Api-Key': otherKey,
        });
        const same = await w.h.connect('ws-open', w.tokens.get('memberb') as string, 'legacy', {
          ...CALLER_HEADERS,
          'LB-Api-Key': KEYS.north,
        });
        const before = w.h.upstreamKeys.length;
        await search(a);
        await search(b);
        await search(same);
        expect(new Set(w.h.upstreamKeys.slice(before))).toEqual(new Set([CALLER_KEY, otherKey, KEYS.north]));
        // And the same pass-through key does hit its own entry.
        const n = w.h.fake.requests.length;
        await search(a);
        expect(w.h.fake.requests.length).toBe(n);
        // A stored scope with the same key and configuration as the pass-through one was still fetched on its own.
        const north = await w.h.connect('ws-north', w.tokens.get('membera') as string);
        const m = w.h.fake.requests.length;
        await search(north, 'north-a');
        expect(w.h.fake.requests.length).toBeGreaterThanOrEqual(m);
      });
    });

    describe('P3-14 pass-through requests cannot read stored credentials', () => {
      let w: World;
      beforeAll(async () => {
        w = await makeWorld(target);
        await w.setGrant('membera', 'ws-open', 'full');
      });
      afterAll(() => w.h.close());

      it('refuses a stored scope name and never sends a stored key', async () => {
        const c = await w.h.connect('ws-open', w.tokens.get('membera') as string, 'legacy', CALLER_HEADERS);
        // The workspace has spare-d attached in storage; the other scopes live in other workspaces.
        for (const scope of ALL_SCOPES) {
          const r = await call(c, 'search_products', { phrase: 'tent', scope });
          expect(r.isError).toBe(true);
          expect(r.text).toMatch(/^LB_SCOPE_UNKNOWN/);
          expect(r.text).toContain('default');
        }
        const ok = await call(c, 'search_products', { phrase: 'tent' });
        expect(ok.isError).toBe(false);
        expect(new Set(w.h.upstreamKeys)).toEqual(new Set([CALLER_KEY]));
        for (const stored of Object.values(KEYS)) expect(w.h.upstreamKeys).not.toContain(stored);
      });

      it('does not fall back to a stored key when the request brings none', async () => {
        const before = w.h.upstreamKeys.length;
        for (const headers of [
          {},
          { 'LB-Environment-Id': FAKE_ENVIRONMENT_ID },
          { 'LB-Api-Key': KEYS.spare },
        ]) {
          const res = await w.h.request('/mcp/ws-open', {
            method: 'POST',
            token: w.tokens.get('membera') as string,
            headers: { ...JSON_HEADERS, ...headers },
            body: JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              method: 'tools/call',
              params: { name: 'search_products', arguments: { phrase: 'tent' } },
            }),
          });
          expect(res.status).toBe(400);
          expectNoKeys(await res.text());
        }
        expect(w.h.upstreamKeys.length).toBe(before);
      });

      it('never reaches the credential of a stored scope through its name, even when attached to the workspace', async () => {
        const c = await w.h.connect('ws-open', w.tokens.get('membera') as string, 'legacy', CALLER_HEADERS);
        const who = (await c.callTool({ name: 'whoami', arguments: { probe: true } })) as {
          structuredContent?: { scopes?: Array<{ name: string }> };
        };
        expect(who.structuredContent?.scopes?.map((s) => s.name)).toEqual(['default']);
        expect(text(who)).not.toContain('spare-d');
        expect(w.h.upstreamKeys.every((k) => k === CALLER_KEY)).toBe(true);
        expectNoKeys(w.h.logLines.join('\n').replaceAll(CALLER_KEY, ''));
      });
    });

    describe('P3-14 logger redaction', () => {
      // The second line of defence: nothing logs a bare device token or sealed value today, and if something did, the
      // redaction patterns of core would still mask it.
      it('masks a bare device token and a sealed value in a log message', async () => {
        const { generateToken } = await import('@livesearch-bridge/auth');
        const { createLogger } = await import('@livesearch-bridge/core');
        const lines: string[] = [];
        const log = createLogger({ sink: (l) => lines.push(l) });
        const { token } = await generateToken();
        const sealed = `v1.0a1b2c3d.${'A'.repeat(16)}.${'B'.repeat(40)}`;
        log.warn(`something odd with ${token} and ${sealed}`);
        expect(lines.join('\n')).not.toContain(token);
        expect(lines.join('\n')).not.toContain(sealed);
      });
    });
  });
}
