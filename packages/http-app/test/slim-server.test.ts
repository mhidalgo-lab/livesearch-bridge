// SPDX-License-Identifier: Apache-2.0
// A request that only calls tools builds a server with just those tools, and prompt completion is attached only to a
// `completion/complete` request (P4-10). Nothing about one user's grant may reach another's, and every answer matches
// the full server's.
import { afterEach, describe, expect, it } from 'vitest';
import { type Harness, makeHarness } from './harness.ts';

let h: Harness;
afterEach(() => h.close());

const call = (id: number, name: string, args: Record<string, unknown> = {}) => ({
  jsonrpc: '2.0',
  id,
  method: 'tools/call',
  params: { name, arguments: args },
});

async function rpc(workspace: string, token: string, body: unknown): Promise<unknown> {
  const res = await h.request(`/mcp/${workspace}`, {
    method: 'POST',
    token,
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify(body),
  });
  const raw = await res.text();
  const data = raw
    .split('\n')
    .filter((l) => l.startsWith('data:'))
    .map((l) => l.slice(5).trim());
  return JSON.parse(data.length > 0 ? (data[0] as string) : raw);
}

const toolNames = (answer: unknown): string[] =>
  ((answer as { result: { tools: Array<{ name: string }> } }).result.tools ?? []).map((t) => t.name).sort();

describe('a request that only calls tools', () => {
  it('serves each user their own grant when requests interleave', async () => {
    h = await makeHarness();
    const narrow = await h.addUser('u1');
    const full = await h.addUser('u2');
    await h.addWorkspace('narrow', 'u1', { tools: ['whoami', 'search_products'] });
    await h.addWorkspace('full', 'u2');

    for (let round = 0; round < 3; round++) {
      // Calls (built slim) and listings (built in full) alternate in one app, which is one isolate on a Worker.
      const ok = (await rpc('narrow', narrow, call(1, 'search_products', { phrase: 'tent' }))) as {
        result: { isError?: boolean };
      };
      expect(ok.result.isError).not.toBe(true);
      expect(
        toolNames(await rpc('full', full, { jsonrpc: '2.0', id: 2, method: 'tools/list' })),
      ).toHaveLength(13);
      expect(toolNames(await rpc('narrow', narrow, { jsonrpc: '2.0', id: 3, method: 'tools/list' }))).toEqual(
        ['search_products', 'whoami'],
      );
      const granted = (await rpc('full', full, call(4, 'get_facets', { phrase: 'tent' }))) as {
        result: { isError?: boolean };
      };
      expect(granted.result.isError).not.toBe(true);
    }
  });

  it('refuses a tool outside the grant exactly as it refuses one that does not exist', async () => {
    h = await makeHarness();
    const token = await h.addUser('u1');
    await h.addWorkspace('narrow', 'u1', { tools: ['whoami'] });
    const ungranted = JSON.stringify(await rpc('narrow', token, call(1, 'get_facets', { phrase: 'tent' })));
    const unknown = JSON.stringify(await rpc('narrow', token, call(1, 'no_such_tool', { phrase: 'tent' })));
    expect(ungranted.replace('get_facets', 'X')).toEqual(unknown.replace('no_such_tool', 'X'));
    // Nothing reached upstream for either.
    expect(h.fake.requests).toHaveLength(0);
    // A mixed batch (one granted, one not) answers each as the full server would.
    const res = await h.request('/mcp/narrow', {
      method: 'POST',
      token,
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify([call(1, 'whoami'), call(2, 'get_facets', { phrase: 'tent' })]),
    });
    const raw = await res.text();
    const messages = (
      raw.includes('data:')
        ? raw
            .split('\n')
            .filter((l) => l.startsWith('data:'))
            .map((l) => JSON.parse(l.slice(5)) as unknown)
        : (JSON.parse(raw) as unknown[])
    ).flat() as Array<{ id: number; result?: { isError?: boolean }; error?: unknown }>;
    expect(messages).toHaveLength(2);
    const byId = new Map(messages.map((m) => [m.id, m]));
    expect(byId.get(1)?.result?.isError).not.toBe(true);
    expect(JSON.stringify(byId.get(2)).replace('get_facets', 'X')).toEqual(
      JSON.stringify(
        (JSON.parse(unknown) as { id: number }).id === 1 ? { ...(JSON.parse(unknown) as object), id: 2 } : {},
      ).replace('no_such_tool', 'X'),
    );
  });

  it('builds the full server for a body that holds anything else', async () => {
    h = await makeHarness();
    const token = await h.addUser('u1');
    await h.addWorkspace('main', 'u1');
    const mixed = await h.request('/mcp/main', {
      method: 'POST',
      token,
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify([call(1, 'whoami'), { jsonrpc: '2.0', id: 2, method: 'tools/list' }]),
    });
    const raw = await mixed.text();
    expect(raw).toContain('search_products');
    expect(raw).toContain('whoami');
  });
});

describe('prompt completion', () => {
  it('is declared and answered although prompts are built without it for other requests', async () => {
    h = await makeHarness();
    const token = await h.addUser('u1');
    await h.addWorkspace('main', 'u1');
    const client = await h.connect('main', token);
    expect(client.getServerCapabilities()?.completions).toBeDefined();
    const prompts = await client.listPrompts();
    expect(prompts.prompts.length).toBeGreaterThan(0);
    const withCategory = prompts.prompts.find((p) => p.arguments?.some((a) => a.name === 'scope'));
    expect(withCategory).toBeDefined();
    const result = await client.complete({
      ref: { type: 'ref/prompt', name: (withCategory as { name: string }).name },
      argument: { name: 'scope', value: '' },
    });
    expect(Array.isArray(result.completion.values)).toBe(true);
    expect(result.completion.values.length).toBeGreaterThan(0);
  });
});
