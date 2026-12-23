// SPDX-License-Identifier: Apache-2.0
// The fake upstream behind a real HTTP server on loopback, for tests and the smoke script that drive the CLI as a
// child process (LB_TEST_ENDPOINT). Node-only: test code, outside the web-runtime sources.
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { FakeCollector } from '../../../packages/core/test/harness/fake-collector.ts';
import type { FakeLiveSearch } from '../../../packages/core/test/harness/index.ts';

export interface FakeHttpServer {
  readonly endpoint: string;
  close(): Promise<void>;
}

export async function serveFake(fake: FakeLiveSearch): Promise<FakeHttpServer> {
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers[k] = v;
    const r = await fake.fetch(`http://${req.headers.host}${req.url}`, {
      method: req.method ?? 'POST',
      headers,
      body: Buffer.concat(chunks).toString('utf8'),
    });
    res.writeHead(r.status, { 'content-type': 'application/json' });
    res.end(await r.text());
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}/graphql`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** The fake OTLP collector on a loopback port. */
export async function serveCollector(
  collector: FakeCollector,
): Promise<{ endpoint: string; close(): Promise<void> }> {
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers[k] = v;
    const r = await collector.fetch(`http://${req.headers.host}${req.url}`, {
      method: req.method ?? 'POST',
      headers,
      body: Buffer.concat(chunks).toString('utf8'),
    });
    res.writeHead(r.status, { 'content-type': 'application/json' });
    res.end(await r.text());
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
