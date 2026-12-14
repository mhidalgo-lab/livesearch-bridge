// SPDX-License-Identifier: Apache-2.0
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { main } from '../src/main.ts';

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))));
});

async function listen(status: number, delayMs = 0): Promise<number> {
  const server = createServer((req, res) => {
    const reply = () => {
      res.statusCode = req.url === '/healthz' ? status : 404;
      res.end('ok');
    };
    if (delayMs > 0) setTimeout(reply, delayMs).unref();
    else reply();
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return (server.address() as AddressInfo).port;
}

async function run(env: Record<string, string | undefined>) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(['healthcheck'], {
    env,
    out: (t) => out.push(t),
    err: (t) => err.push(t),
  });
  return { code, out, err };
}

describe('healthcheck', () => {
  it('exits 0 and prints nothing when /healthz answers 200', async () => {
    const port = await listen(200);
    expect(await run({ LB_SERVE_PORT: String(port) })).toEqual({ code: 0, out: [], err: [] });
  });

  it('ignores other LB_* settings, valid or not', async () => {
    const port = await listen(200);
    const result = await run({
      LB_SERVE_PORT: String(port),
      LB_API_KEY: 'x',
      LB_DB_PATH: '\0bad',
      LB_SERVE_HOST: '??',
    });
    expect(result.code).toBe(0);
  });

  it('exits 1 with one stderr line on a non-200 answer', async () => {
    const port = await listen(503);
    const result = await run({ LB_SERVE_PORT: String(port) });
    expect(result.code).toBe(1);
    expect(result.out).toEqual([]);
    expect(result.err).toHaveLength(1);
  });

  it('exits 1 when nothing listens', async () => {
    const port = await listen(200);
    await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))));
    const result = await run({ LB_SERVE_PORT: String(port) });
    expect(result.code).toBe(1);
    expect(result.err).toHaveLength(1);
  });

  it('rejects an invalid LB_SERVE_PORT without a request', async () => {
    const result = await run({ LB_SERVE_PORT: 'abc' });
    expect(result.code).toBe(1);
    expect(result.err).toHaveLength(1);
  });

  it('gives up after 3 seconds on a hanging server', async () => {
    const port = await listen(200, 10_000);
    const started = Date.now();
    const result = await run({ LB_SERVE_PORT: String(port) });
    expect(result.code).toBe(1);
    expect(Date.now() - started).toBeLessThan(5000);
  }, 10_000);
});
