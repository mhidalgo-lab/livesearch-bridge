// SPDX-License-Identifier: Apache-2.0
// The tool catalogue as clients see it: names, descriptions, argument vocabulary and the tools/list size budget.
import { describe, expect, it } from 'vitest';
import {
  ARGUMENT_VOCABULARY,
  CORE_TOOLS,
  collectPropertyNames,
  DEFAULT_GROUPS,
  inputJsonSchema,
  ToolRegistry,
} from '../src/index.ts';
import { connect } from './helpers.ts';

const MAX_DESCRIPTION_CHARS = 600;
/** tools/list in bytes: a budget, so adding text is a decision (clients pay for it on every turn). */
// Two budgets, because a caller sees one of two catalogues. The default catalogue (DEFAULT_GROUPS: what a caller
// without the admin group lists) takes about 24.1 KB (2026-12-21, 13 tools plus the diagnostics of phases 2-5); its
// budget keeps about 25% headroom. The admin group (ADR-0020) is opt-in and adds six tools; the full catalogue with it
// enabled takes about 33.1 KB, and its budget keeps about 15% headroom over that. Adding text to either is a decision.
const TOOLS_LIST_BUDGET_BYTES = 30_000;
const TOOLS_LIST_WITH_ADMIN_BUDGET_BYTES = 38_000;

describe('catalogue', () => {
  it('registers cleanly', () => {
    const r = new ToolRegistry();
    for (const t of CORE_TOOLS) r.register(t);
    expect(r.list()).toHaveLength(CORE_TOOLS.length);
  });

  it('every description is purpose-first, bounded, says whether it pages and names a related tool', () => {
    const names = CORE_TOOLS.map((t) => t.name);
    for (const t of CORE_TOOLS) {
      expect(t.description.length, t.name).toBeLessThanOrEqual(MAX_DESCRIPTION_CHARS);
      expect(t.description, t.name).toMatch(/Paged: pass nextCursor back as cursor\.|Not paged\./);
      expect(t.description, t.name).toMatch(/^[A-Z][a-z]+ /);
      if (t.name !== 'whoami')
        expect(
          names.some((n) => n !== t.name && t.description.includes(n)),
          t.name,
        ).toBe(true);
      if (t.cost >= 5)
        expect(t.description, t.name).toMatch(new RegExp(`Cold call: up to ${t.cost} Live Search requests`));
    }
  });

  it('descriptions do not overlap too much', () => {
    const words = (s: string) => new Set(s.toLowerCase().match(/[a-z]{4,}/g) ?? []);
    for (const a of CORE_TOOLS) {
      for (const b of CORE_TOOLS) {
        if (a.name >= b.name) continue;
        const x = words(a.description);
        const y = words(b.description);
        const inter = [...x].filter((w) => y.has(w)).length;
        const jaccard = inter / (x.size + y.size - inter);
        expect(jaccard, `${a.name} vs ${b.name}`).toBeLessThan(0.3);
      }
    }
  });

  it('uses only the shared argument vocabulary at the top level', () => {
    for (const t of CORE_TOOLS) {
      const props = Object.keys((inputJsonSchema(t)['properties'] ?? {}) as Record<string, unknown>);
      for (const p of props) expect(ARGUMENT_VOCABULARY, `${t.name}.${p}`).toContain(p);
      expect([...collectPropertyNames(inputJsonSchema(t))].length).toBeGreaterThan(0);
    }
  });

  it('keeps tools/list within its budget, with and without the admin group', async () => {
    const defaults = CORE_TOOLS.filter((x) => DEFAULT_GROUPS.includes(x.group));
    expect(defaults.length).toBeLessThan(CORE_TOOLS.length);
    expect(defaults.every((x) => x.group !== 'admin')).toBe(true);
    const base = await (await connect(undefined, { tools: defaults })).client.listTools();
    expect(base.tools.map((x) => x.name).sort()).toEqual(defaults.map((x) => x.name).sort());
    expect(JSON.stringify(base).length).toBeLessThanOrEqual(TOOLS_LIST_BUDGET_BYTES);

    const t = await connect();
    const list = await t.client.listTools();
    expect(list.tools.map((x) => x.name).sort()).toEqual(CORE_TOOLS.map((x) => x.name).sort());
    expect(JSON.stringify(list).length).toBeLessThanOrEqual(TOOLS_LIST_WITH_ADMIN_BUDGET_BYTES);
    for (const tool of list.tools) expect(tool.annotations?.readOnlyHint, tool.name).toBe(true);
  });

  it('lists prompts and the filters resource', async () => {
    const t = await connect();
    expect((await t.client.listPrompts()).prompts.map((p) => p.name).sort()).toEqual([
      'audit-facet-config',
      'audit-search-quality',
      'check-listing-quality',
      'compare-search-scopes',
      'explain-product-ranking',
      'explain-search-results',
      'investigate-facet',
      'investigate-missing-product',
      'review-merchandising-rules',
      'review-search-performance',
    ]);
    const res = await t.client.readResource({ uri: 'livesearch://reference/filters' });
    expect(JSON.stringify(res)).toContain('categoryPath');
  });

  it('registry refuses secret-like arguments and non-read kinds', async () => {
    const { z } = await import('zod');
    const r = new ToolRegistry();
    const base = {
      title: 'X',
      description: 'A test tool that does a thing.',
      group: 'search' as const,
      cost: 1,
      handler: async () => ({ text: '' }),
    };
    expect(() =>
      r.register({
        ...base,
        name: 'bad_secret',
        kind: 'read',
        inputSchema: z.object({ api_key: z.string() }),
      }),
    ).toThrow(/secret-like/);
    expect(() =>
      r.register({ ...base, name: 'bad_write', kind: 'write', inputSchema: z.object({}) }),
    ).toThrow(/read tools only/);
    expect(() =>
      r.register({
        ...base,
        name: 'bad_group',
        kind: 'read',
        group: 'writes',
        inputSchema: z.object({}),
      } as never),
    ).toThrow(/reserved/);
  });
});
