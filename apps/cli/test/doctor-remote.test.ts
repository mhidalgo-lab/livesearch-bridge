// SPDX-License-Identifier: Apache-2.0
// `doctor --remote` against servers that are not what they should be: the URL may point anywhere.
import type { FetchLike } from '@livesearch-bridge/core';
import { describe, expect, it } from 'vitest';
import { doctorRemote } from '../src/doctor-remote.ts';

const TOKEN = 'lbt_aaaaaaaa_0123456789012345678901234567890123456789012';
const URL_OK = 'https://bridge.example.com/mcp/main';

async function run(fetchImpl: FetchLike, args: string[] = ['--remote', URL_OK], token: string = TOKEN) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await doctorRemote(
    args,
    { env: { LB_REMOTE_TOKEN: token }, out: (t) => out.push(t), err: (t) => err.push(t) },
    fetchImpl,
  );
  return { code, out: out.join('\n'), err: err.join('\n'), all: [...out, ...err].join('\n') };
}

const answer =
  (body: string, status = 200, headers: Record<string, string> = {}): FetchLike =>
  async () =>
    new Response(body, { status, headers: { 'content-type': 'application/json', ...headers } });

const rpc = (results: Record<string, unknown>, sse = false): FetchLike => {
  return async (_url, init) => {
    const { id, method } = JSON.parse(String(init.body)) as { id: number; method: string };
    const message = JSON.stringify({ jsonrpc: '2.0', id, result: results[method] });
    return new Response(sse ? `event: message\ndata: ${message}\n\n` : message, {
      headers: { 'content-type': sse ? 'text/event-stream' : 'application/json' },
    });
  };
};

describe('doctor --remote', () => {
  it('refuses a plain http URL, a bad URL, a token in the arguments and a missing token', async () => {
    const never: FetchLike = async () => {
      throw new Error('must not be called');
    };
    for (const url of ['http://bridge.example.com/mcp/main', 'nope', `https://u:${TOKEN}@host/mcp/a`]) {
      const r = await run(never, ['--remote', url]);
      expect(r.code).toBe(2);
      expect(r.all).not.toContain(TOKEN);
    }
    const inArgs = await run(never, ['--remote', URL_OK, '--token', TOKEN]);
    expect(inArgs.code).toBe(2);
    expect(inArgs.all).not.toContain(TOKEN);
    expect((await run(never, ['--remote', URL_OK], '')).code).toBe(2);
  });

  it('never follows a redirect, so the token stays where it was sent', async () => {
    const seen: Array<{ url: string; redirect: RequestInit['redirect'] }> = [];
    const r = await run(async (url, init) => {
      seen.push({ url, redirect: init.redirect });
      return new Response(null, { status: 302, headers: { location: 'https://elsewhere.example/' } });
    });
    expect(r.code).toBe(4);
    expect(seen).toEqual([{ url: URL_OK, redirect: 'manual' }]);
  });

  it('says when the URL is not a bridge, and when the server cannot be reached', async () => {
    for (const fetchImpl of [
      answer('<html>hello</html>', 200, { 'content-type': 'text/html' }),
      answer('not found', 404),
      answer('x'.repeat(2 * 1024 * 1024)),
      rpc({ initialize: { serverInfo: { name: 'something-else', version: '1' } } }),
    ]) {
      expect((await run(fetchImpl)).code).toBe(4);
    }
    const down = await run(async () => {
      throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } });
    });
    expect(down.code).toBe(3);
    expect(down.err).toContain('ECONNREFUSED');
  });

  it('cleans what the server says before printing it, and reads an event stream', async () => {
    const hostile = `\u001b[2J\u202eevil\n${TOKEN}`;
    const r = await run(
      rpc(
        {
          initialize: { serverInfo: { name: 'livesearch-bridge', version: hostile } },
          'tools/list': { tools: [{ name: 'whoami' }, { name: hostile }] },
          'tools/call': {
            structuredContent: {
              scopes: [{ name: hostile, environment: hostile, api: hostile, admin: hostile }],
              check: { status: 'failed', code: hostile },
              hiddenByBudget: [hostile],
            },
          },
        },
        true,
      ),
    );
    expect(r.code).toBe(1);
    expect(r.out).toContain('Scopes granted:');
    expect(r.all).not.toContain(TOKEN);
    // biome-ignore lint/suspicious/noControlCharactersInRegex: none may reach the terminal.
    expect(r.all.replaceAll('\n', '')).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u202e]/);
  });

  it('reports a refused whoami by its code', async () => {
    const r = await run(
      rpc({
        initialize: { serverInfo: { name: 'livesearch-bridge', version: '1' } },
        'tools/list': { tools: [{ name: 'whoami' }] },
        'tools/call': {
          isError: true,
          _meta: { 'livesearch-bridge/error': { code: 'LB_BUDGET_EXHAUSTED' } },
        },
      }),
    );
    expect(r.code).toBe(1);
    expect(r.err).toContain('LB_BUDGET_EXHAUSTED');
  });
});
