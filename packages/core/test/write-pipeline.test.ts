// SPDX-License-Identifier: Apache-2.0
// The write pipeline (ADR-0021), through a real MCP client over an in-memory transport.
import { describe, expect, it } from 'vitest';
import { issueTicket, mutateAdmin } from '../src/graphql/admin-write-client.ts';
import { definedMutations, defineMutation } from '../src/graphql/document.ts';
import {
  applyChange,
  defineTool,
  ErrorCode,
  type LbError,
  queryAdmin,
  STALE_CLAIM_MS,
  statusAt,
  ToolRegistry,
  type WriteHost,
} from '../src/index.ts';
import { diffRows, visible } from '../src/writes/describe.ts';
import { FakeLiveSearch, testAdminScope, testContext, testWriteHost } from './harness/index.ts';
import { connect } from './helpers.ts';

const yes = () => ({ action: 'accept', content: { approve: true } });
const NEW = { type: 'one_way', anchor: 'stove', terms: ['burner'] };

async function setup(
  onApproval?: (message: string) => Record<string, unknown>,
  host: Partial<WriteHost> = {},
  admin: Parameters<typeof testAdminScope>[1] = { writes: true },
) {
  const fake = new FakeLiveSearch({ admin: { writable: true } });
  const writes = testWriteHost(host);
  const scope = await testAdminScope({}, admin);
  const t = await connect(fake, { scopes: [scope], writes, ...(onApproval ? { onApproval } : {}) });
  const synonyms = () =>
    (fake.admin.answers['synonyms'] as { synonymsGroups: Array<Record<string, unknown>> }).synonymsGroups;
  return { fake, writes, t, scope, synonyms, rows: () => [...writes.store.rows.values()] };
}

describe('approval through elicitation', () => {
  it('shows the exact change, applies it once and keeps every other group', async () => {
    const seen: string[] = [];
    const s = await setup((m) => {
      seen.push(m);
      return yes();
    });
    const before = structuredClone(s.synonyms());
    const r = await s.t.call('create_synonym_group', NEW);
    expect(r.isError).toBe(false);
    expect(r.structured?.['status']).toBe('applied');
    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain('LIVE: approving puts this in front of shoppers');
    expect(seen[0]).toContain('"stove"');
    expect(seen[0]).toContain('"burner"');
    expect(s.synonyms()).toHaveLength(before.length + 1);
    expect(
      s
        .synonyms()
        .slice(0, -1)
        .map((g) => [g['id'], g['terms']]),
    ).toEqual(before.map((g) => [g['id'], g['terms']]));
    expect(s.fake.admin.mutations).toHaveLength(1);
    expect(s.writes.store.audit).toEqual(['claim elicitation create_synonym_group']);
    expect(s.rows()[0]?.status).toBe('applied');
  });

  it.each([
    ['declined', { action: 'decline' }],
    ['cancelled', { action: 'cancel' }],
    ['accepted with no', { action: 'accept', content: { approve: false } }],
  ])('writes nothing when it is %s', async (_n, answer) => {
    const s = await setup(() => answer);
    const r = await s.t.call('create_synonym_group', NEW);
    expect(r.structured?.['status']).toBe('rejected');
    expect(s.fake.admin.mutations).toHaveLength(0);
    expect(s.rows()[0]?.status).toBe('rejected');
  });

  it('a client without elicitation gets a preview, and nothing is stored', async () => {
    const s = await setup();
    const r = await s.t.call('create_synonym_group', NEW);
    expect(r.structured?.['status']).toBe('preview_only');
    expect(s.rows()).toHaveLength(0);
    expect(s.fake.admin.mutations).toHaveLength(0);
  });

  it('a prompt declined after the change was applied on its page says so', async () => {
    const s = await setup(
      () => {
        const [change] = [...s.writes.store.rows.values()];
        if (change) s.writes.store.rows.set(change.id, { ...change, status: 'applied', outcome: 'ok' });
        return { action: 'decline' };
      },
      { pageUrl: (id) => `https://b.example/${id}` },
    );
    const r = await s.t.call('create_synonym_group', NEW);
    expect(r.structured?.['status']).toBe('applied');
    expect(r.text).not.toContain('nothing was changed');
  });

  it('shows a one-condition any/all switch, and tells hidden characters from their codes', async () => {
    const item = { id: 'r', name: 'n', status: 'INACTIVE', events: [] };
    const group = (joinOperator: string) => ({
      ...item,
      queryConditionGroup: { joinOperator, queryConditions: [{ type: 'EQUALS', value: 'a' }] },
    });
    const target = { kind: 'search-rules' } as const;
    expect(diffRows({ target, before: group('AND'), after: group('OR') })).toEqual([
      { field: 'conditions needed', before: 'all', after: 'any' },
    ]);
    const words = (term: string) => ({ id: 's', type: 'EQUIVALENT', anchor: '', terms: [term] });
    const swap = {
      target: { kind: 'synonyms' },
      before: words('a\u200B'),
      after: words('a\\u{200B}'),
    } as const;
    expect(diffRows(swap)).toHaveLength(1);
  });

  it('dry_run asks nobody', async () => {
    let asked = 0;
    const s = await setup(() => {
      asked++;
      return yes();
    });
    const r = await s.t.call('create_synonym_group', { ...NEW, dry_run: true });
    expect(r.structured?.['status']).toBe('dry_run');
    expect([asked, s.rows().length, s.fake.admin.mutations.length]).toEqual([0, 0, 0]);
  });

  it('where client prompts are not allowed, only the page approves', async () => {
    const pageUrl = (id: string) => `https://bridge.example/admin/changes/${id}`;
    const s = await setup(yes, { prompts: false, pageUrl });
    const r = await s.t.call('create_synonym_group', NEW);
    expect(r.structured?.['status']).toBe('pending');
    expect(s.rows()[0]?.nonceHash).toBeNull();
    const change = { ...(s.rows()[0] as object), nonceHash: 'a'.repeat(64) } as never;
    const ctx = testContext({ fetch: s.fake.fetch, scopes: [s.scope], writes: s.writes });
    const forged = { by: 'local', via: 'elicitation', nonceHash: 'a'.repeat(64) } as const;
    await expect(applyChange(ctx, s.writes, change, forged)).rejects.toThrow(/cannot be approved from here/);
    const bare = await setup(yes, { prompts: false });
    expect((await bare.t.call('create_synonym_group', NEW)).structured?.['status']).toBe('preview_only');
    expect(s.fake.admin.mutations.length + bare.fake.admin.mutations.length).toBe(0);
  });

  it('a second-person workspace, and a change too long to show whole, only get the page', async () => {
    const pageUrl = (id: string) => `https://bridge.example/admin/changes/${id}`;
    const s = await setup(yes, { policy: 'second-person', pageUrl });
    const r = await s.t.call('create_synonym_group', NEW);
    expect(r.structured?.['status']).toBe('pending');
    expect(r.structured?.['approval_url']).toBe(pageUrl(String(r.structured?.['change_id'])));
    expect(s.rows()[0]?.nonceHash).toBeNull();
    const long = await setup(yes);
    const terms = Array.from({ length: 60 }, (_, i) => `${'x'.repeat(100)}${i}`);
    const l = await long.t.call('create_synonym_group', { type: 'equivalent', terms });
    expect(l.structured?.['status']).toBe('preview_only');
    expect(long.fake.admin.mutations).toHaveLength(0);
  });
});

describe('what stops a write', () => {
  it('a list that changed while the person was deciding', async () => {
    const s = await setup(() => {
      s.synonyms().push({ id: 'other', type: 'EQUIVALENT', anchor: null, terms: ['a', 'b'] });
      return yes();
    });
    const r = await s.t.call('create_synonym_group', NEW);
    expect(r.text).toContain(ErrorCode.Conflict);
    expect(s.fake.admin.mutations).toHaveLength(0);
    expect(s.synonyms().some((g) => g['id'] === 'other')).toBe(true);
    expect(s.rows()[0]?.status).toBe('failed');
  });

  it('an audit row that cannot be written', async () => {
    const s = await setup(yes);
    s.writes.store.auditFails = true;
    expect((await s.t.call('create_synonym_group', NEW)).isError).toBe(true);
    expect(s.fake.admin.mutations).toHaveLength(0);
  });

  it('the hourly limit', async () => {
    const s = await setup(yes, { perHour: 1 });
    expect((await s.t.call('create_synonym_group', NEW)).isError).toBe(false);
    const r = await s.t.call('create_synonym_group', { ...NEW, anchor: 'pot' });
    expect(r.text).toContain(ErrorCode.WriteLimit);
    expect(s.fake.admin.mutations).toHaveLength(1);
  });

  it('a scope or a host that does not allow writes', async () => {
    const noScope = await setup(yes, {}, {});
    expect((await noScope.t.call('create_synonym_group', NEW)).text).toContain(ErrorCode.WriteRefused);
    const ctx = testContext({ fetch: noScope.fake.fetch, scopes: [noScope.scope] });
    const registry = new ToolRegistry();
    const { CORE_TOOLS } = await import('../src/index.ts');
    for (const tool of CORE_TOOLS) registry.register(tool);
    const groups = ['writes'];
    expect(registry.select({ groups, adminAvailable: true })).toEqual([]);
    expect(registry.select({ groups, writesAvailable: true }).length).toBeGreaterThan(0);
    expect(ctx.writes).toBeUndefined();
  });

  it.each([
    ['a null group', { synonymsGroups: [null] }],
    [
      'a group without an id',
      { synonymsGroups: [{ id: null, type: 'EQUIVALENT', anchor: null, terms: ['a'] }] },
    ],
    ['a null term', { synonymsGroups: [{ id: 'x', type: 'EQUIVALENT', anchor: null, terms: ['a', null] }] }],
    [
      'a duplicate id',
      { synonymsGroups: [1, 2].map(() => ({ id: 'x', type: 'ONE_WAY', anchor: 'a', terms: ['b'] })) },
    ],
    ['no list at all', { synonymsGroups: null }],
  ])('a list that cannot be sent back exactly: %s', async (_n, answer) => {
    const s = await setup(yes);
    s.fake.admin.setAnswer('synonyms', answer);
    expect((await s.t.call('create_synonym_group', NEW)).text).toContain(ErrorCode.WriteRefused);
    expect(s.fake.admin.mutations).toHaveLength(0);
  });
});

describe('the outcome of a write', () => {
  it.each([
    ['reject', 'failed'],
    ['error', 'unknown'],
    ['unavailable', 'unknown'],
    ['ignored', 'unknown'],
    // Stored, though the answer was lost: reading back finds it.
    ['lost', 'applied'],
  ] as const)('%s reads as %s, and the mutation is never sent twice', async (fault, status) => {
    const s = await setup(yes);
    s.fake.admin.nextFault = fault;
    const r = await s.t.call('create_synonym_group', NEW);
    expect(r.structured?.['status']).toBe(status);
    expect(s.rows()[0]?.status).toBe(status);
    const sent = s.fake.admin.requests.filter((q) => /^\s*mutation/.test(q.query));
    expect(sent).toHaveLength(1);
  });
});

describe('a write this server refused to send', () => {
  it('is failed, not unknown', async () => {
    const s = await setup(undefined, { pageUrl: (id) => `https://b.example/${id}` });
    await s.t.call('create_synonym_group', NEW);
    const change = s.rows()[0] as NonNullable<ReturnType<typeof s.rows>[0]>;
    const ctx = testContext({
      fetch: s.fake.fetch,
      scopes: [s.scope],
      writes: s.writes,
      limits: { callBudget: 1 },
    });
    const result = await applyChange(ctx, s.writes, change, { by: 'someone', via: 'page' });
    expect(result).toEqual({ status: 'failed', outcome: ErrorCode.BudgetExhausted });
    expect(s.fake.admin.mutations).toHaveLength(0);
  });

  it('a claim that never finished reads as unknown', () => {
    const c = { status: 'applying', decidedAt: 1000, expiresAt: 5000 } as never;
    expect(statusAt(c, 1000 + STALE_CLAIM_MS - 1)).toBe('applying');
    expect(statusAt(c, 1000 + STALE_CLAIM_MS)).toBe('unknown');
  });
});

describe('who may approve', () => {
  const page = { by: 'someone', via: 'page' } as const;
  async function pending(host: Partial<WriteHost> = {}) {
    const s = await setup(undefined, { pageUrl: (id) => `https://b.example/${id}`, ...host });
    await s.t.call('create_synonym_group', NEW);
    const change = s.rows()[0];
    if (change === undefined) throw new Error('no change');
    const ctx = () => testContext({ fetch: s.fake.fetch, scopes: [s.scope], writes: s.writes });
    return { ...s, change, ctx };
  }
  const code = (p: Promise<unknown>) =>
    p.then(
      () => 'ok',
      (e: LbError) => e.code,
    );

  it('a page approval applies once; a replay is refused', async () => {
    const s = await pending();
    expect(await applyChange(s.ctx(), s.writes, s.change, page)).toEqual({
      status: 'applied',
      outcome: 'ok',
    });
    expect(await code(applyChange(s.ctx(), s.writes, s.change, page))).toBe(ErrorCode.ApprovalInvalid);
    expect(s.fake.admin.mutations).toHaveLength(1);
  });

  it('two approvals at the same time apply once', async () => {
    const s = await pending();
    const both = await Promise.all([1, 2].map(() => code(applyChange(s.ctx(), s.writes, s.change, page))));
    expect(both.sort()).toEqual([ErrorCode.ApprovalInvalid, 'ok'].sort());
    expect(s.fake.admin.mutations).toHaveLength(1);
  });

  it('second-person refuses the requester and takes somebody else', async () => {
    const s = await pending({ policy: 'second-person' });
    const own = { by: 'local', via: 'page' } as const;
    expect(await code(applyChange(s.ctx(), s.writes, s.change, own))).toBe(ErrorCode.ApprovalInvalid);
    expect(await code(applyChange(s.ctx(), s.writes, s.change, page))).toBe('ok');
  });

  it('refuses elicitation for a change that was offered on its page, another workspace and an expired change', async () => {
    const s = await pending();
    const forged = { by: 'local', via: 'elicitation', nonceHash: 'a'.repeat(64) } as const;
    expect(await code(applyChange(s.ctx(), s.writes, s.change, forged))).toBe(ErrorCode.ApprovalInvalid);
    const other = { ...s.writes, workspaceId: 'w2' };
    expect(await code(applyChange(s.ctx(), other, s.change, page))).toBe(ErrorCode.NotFound);
    const late = { ...s.ctx(), clock: { now: () => s.change.expiresAt } };
    expect(await code(applyChange(late, s.writes, s.change, page))).toBe(ErrorCode.ApprovalInvalid);
    expect(s.fake.admin.mutations).toHaveLength(0);
  });

  it('refuses when the scope points at another store view than it did', async () => {
    const s = await pending();
    const moved = testContext({
      fetch: s.fake.fetch,
      scopes: [await testAdminScope({ storeViewCode: 'other' }, { writes: true })],
      writes: s.writes,
    });
    expect(await code(applyChange(moved, s.writes, s.change, page))).toBe(ErrorCode.Conflict);
  });
});

describe('undo', () => {
  it('takes a change back through the same approval, and refuses after a later edit', async () => {
    const s = await setup(yes);
    const before = structuredClone(s.synonyms());
    const made = await s.t.call('delete_synonym_group', { id: 'syn-2' });
    expect(s.synonyms().map((g) => g['id'])).toEqual(['syn-1']);
    const id = String(made.structured?.['change_id']);
    const undone = await s.t.call('undo_change', { id });
    expect(undone.structured?.['status']).toBe('applied');
    expect(
      s
        .synonyms()
        .map((g) => [g['id'], g['terms']])
        .sort(),
    ).toEqual(before.map((g) => [g['id'], g['terms']]).sort());
    const edit = await s.t.call('update_synonym_group', { id: 'syn-1', add_terms: ['yurt'] });
    (s.synonyms().find((g) => g['id'] === 'syn-1') as { terms: string[] }).terms = ['changed', 'since'];
    const late = await s.t.call('undo_change', { id: String(edit.structured?.['change_id']) });
    expect(late.text).toContain(ErrorCode.Conflict);
  });
});

it('a change made for another store view cannot be seen or undone from this one', async () => {
  const s = await setup(yes);
  const made = await s.t.call('delete_synonym_group', { id: 'syn-2' });
  const id = String(made.structured?.['change_id']);
  const moved = await testAdminScope({ storeViewCode: 'other' }, { writes: true });
  const t = await connect(s.fake, { scopes: [moved], writes: s.writes, onApproval: yes });
  expect((await t.call('undo_change', { id })).text).toContain(ErrorCode.NotFound);
  expect((await t.call('list_changes')).structured?.['items']).toEqual([]);
  expect(s.fake.admin.mutations).toHaveLength(1);
});

describe('nothing else can write', () => {
  it('only the pinned mutations exist', () => {
    expect(
      definedMutations()
        .map((d) => d.name)
        .sort(),
    ).toEqual(['LbDeleteCategoryRule', 'LbSaveCategoryRule', 'LbSaveSearchRules', 'LbSaveSynonyms']);
  });

  it('a mutation needs a live ticket, used once, and the read client refuses it', async () => {
    const s = await setup();
    const doc = definedMutations().find((d) => d.name === 'LbSaveSynonyms') as never;
    const ctx = testContext({ fetch: s.fake.fetch, scopes: [s.scope] });
    const send = (ticket: { changeId: string }) =>
      mutateAdmin(ctx, s.scope as never, doc, { items: [] }, ticket);
    await expect(send({ changeId: 'x' })).rejects.toThrow(/no approved change/);
    const ticket = issueTicket('x');
    await send(ticket);
    await expect(send(ticket)).rejects.toThrow(/no approved change/);
    await expect(queryAdmin(ctx, s.scope, doc, {})).rejects.toThrow(/not a query/);
    expect(() => defineMutation('query X { a }')).toThrow();
    expect(() => defineMutation('mutation X { a(b: "c") }')).toThrow(/string literal/);
  });

  it('the registry takes write tools from defineWriteTool only', async () => {
    const { z } = await import('zod');
    const tool = (over: object) =>
      defineTool({
        name: 'sneaky',
        title: 'X',
        description: 'Change things. A person must approve.',
        kind: 'write',
        group: 'writes',
        cost: 1,
        inputSchema: z.object({}),
        handler: async () => ({ text: '' }),
        ...over,
      } as never);
    expect(() => new ToolRegistry().register(tool({}))).toThrow(/defineWriteTool/);
    expect(() => new ToolRegistry().register(tool({ group: 'search' }))).toThrow(/only the writes group/);
  });
});

it('shows characters a person cannot see', () => {
  expect(visible('a\u202Eb\u200Bc d\u00A0e')).toBe('a\\u{202E}b\\u{200B}c d\\u{A0}e');
  for (const c of ['\u1680', '\u2800', '\u{1D173}', '\uE000', '\u0600', '\uFFFC', '\uFE0F'])
    expect(visible(c)).toMatch(/^\\u\{/);
  expect(visible('Zelt für 2 – “groß” 帳篷')).toBe('Zelt für 2 – “groß” 帳篷');
});
