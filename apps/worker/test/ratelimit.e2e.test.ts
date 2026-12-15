// SPDX-License-Identifier: Apache-2.0
// Rate limiting through the built Worker bundle in Miniflare (P4-04): the Rate Limiting bindings (default) and the
// SQLite-backed Durable Object (opt in), plus the authentication failure throttle.
import { afterAll, describe, expect, it } from 'vitest';
import { randomSecret, removeBundle, startWorker, type WorkerHarness } from './harness.ts';

afterAll(removeBundle);

interface Owner {
  readonly admin: string;
  readonly userId: string;
}

/** Bootstraps an owner and returns its admin token and user id. */
async function bootstrapOwner(w: WorkerHarness, secret: string): Promise<Owner> {
  const res = await w.json<{ adminToken: { token: string } }>('/admin/v1/bootstrap', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'lb-bootstrap-secret': secret },
    body: JSON.stringify({ owner: { name: 'Owner' } }),
  });
  expect(res.status).toBe(201);
  const admin = res.body.adminToken.token;
  const me = await w.json<{ user: { id: string } }>('/admin/v1/me', { token: admin });
  return { admin, userId: me.body.user.id };
}

/** Another MCP token of the same user (its own token bucket, the same user bucket). */
async function extraToken(w: WorkerHarness, owner: Owner, name: string): Promise<string> {
  const res = await w.json<{ token: string }>(`/admin/v1/users/${owner.userId}/tokens`, {
    method: 'POST',
    token: owner.admin,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name, scope: 'mcp' }),
  });
  expect(res.status).toBe(201);
  return res.body.token;
}

/** One MCP request. The workspace does not exist, so a request that passes the rate gate answers 404. */
const call = (
  w: WorkerHarness,
  token: string,
  body: unknown = { jsonrpc: '2.0', id: 1, method: 'tools/list' },
) =>
  w.request('/mcp/nowhere', {
    method: 'POST',
    token,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

const toolCall = (id: number) => ({
  jsonrpc: '2.0',
  id,
  method: 'tools/call',
  params: { name: 'whoami', arguments: {} },
});

/** Sends requests until one is refused; returns how many passed. */
async function untilRefused(
  w: WorkerHarness,
  token: string,
  max = 50,
): Promise<{ passed: number; refused: Response }> {
  for (let passed = 0; passed < max; passed++) {
    const res = await call(w, token);
    if (res.status === 429) return { passed, refused: res };
    expect(res.status).toBe(404);
  }
  throw new Error('never refused');
}

describe('worker rate limiting: Rate Limiting bindings (default)', () => {
  const SECRET = randomSecret();
  let w: WorkerHarness;
  let owner: Owner;
  it('starts', async () => {
    w = await startWorker(
      { LB_BOOTSTRAP_SECRET: SECRET },
      { rateLimits: { RATE_LIMIT_TOKEN: 4, RATE_LIMIT_USER: 100, AUTH_FAILURES: 3 } },
    );
    owner = await bootstrapOwner(w, SECRET);
  });
  afterAll(() => w?.close());

  it('refuses over the token limit with 429 and the binding period as Retry-After', async () => {
    const a = await extraToken(w, owner, 'a');
    const { passed, refused } = await untilRefused(w, a);
    expect(passed).toBe(4);
    expect(refused.headers.get('retry-after')).toBe('60');
    expect((await refused.json()) as { error: { code: string } }).toMatchObject({
      error: { code: 'rate_limited' },
    });
  });

  it('counts a batch per tools/call', async () => {
    const b = await extraToken(w, owner, 'b');
    // Cost 1 for the request, then 2 more for the other calls of the batch: 3 of 4 units.
    expect((await call(w, b, [toolCall(1), toolCall(2), toolCall(3)])).status).not.toBe(429);
    expect((await call(w, b)).status).toBe(404);
    expect((await call(w, b)).status).toBe(429);
  });

  it('throttles failed authentications per client, but never a valid token', async () => {
    const bad = `lbt_${randomSecret()}`;
    const statuses: number[] = [];
    for (let i = 0; i < 5; i++) statuses.push((await call(w, bad)).status);
    expect(statuses).toEqual([401, 401, 401, 429, 429]);
    const throttled = await call(w, bad);
    expect(throttled.headers.get('retry-after')).toBe('60');
    // The same client address, a valid token: verified first, so not refused.
    expect((await w.request('/admin/v1/me', { token: owner.admin })).status).toBe(200);
  });
});

describe('worker rate limiting: Durable Object limiter (opt in)', () => {
  const SECRET = randomSecret();
  let w: WorkerHarness;
  let owner: Owner;
  it('starts', async () => {
    // token 5 and user 10 per minute: exact, whatever the binding limits are.
    w = await startWorker({
      LB_BOOTSTRAP_SECRET: SECRET,
      LB_RATE_LIMITER: 'durable-object',
      LB_RATE_LIMIT_PER_MINUTE: '5',
    });
    owner = await bootstrapOwner(w, SECRET);
  });
  afterAll(() => w?.close());

  it('counts exactly and refuses with a Retry-After that fits the refill', async () => {
    const a = await extraToken(w, owner, 'a');
    const { passed, refused } = await untilRefused(w, a);
    expect(passed).toBe(5);
    // One unit of a 5-per-minute bucket refills in 12 seconds.
    const wait = Number(refused.headers.get('retry-after'));
    expect(wait).toBeGreaterThanOrEqual(1);
    expect(wait).toBeLessThanOrEqual(12);
  });

  it('is all-or-nothing: a refusal by the token bucket leaves the user bucket untouched', async () => {
    // The user bucket holds 10. Token a spent 5 above; refused calls must not have charged the user, so a second token
    // still gets its full 5 (a limiter that debited the user on refusal would have fewer left).
    const a = await extraToken(w, owner, 'a2');
    for (let i = 0; i < 5; i++) expect((await call(w, a)).status).toBe(404);
    for (let i = 0; i < 4; i++) expect((await call(w, a)).status).toBe(429);
    const b = await extraToken(w, owner, 'b');
    const { passed } = await untilRefused(w, b);
    // User bucket: 10 - 5 (first test) - 5 (this test) = 0, so b is refused at once by the user bucket.
    expect(passed).toBe(0);
  });

  it('keeps users apart: another user has its own objects and buckets', async () => {
    const other = await w.json<{ id: string }>('/admin/v1/users', {
      method: 'POST',
      token: owner.admin,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Second', role: 'member' }),
    });
    expect(other.status).toBe(201);
    const token = await w.json<{ token: string }>(`/admin/v1/users/${other.body.id}/tokens`, {
      method: 'POST',
      token: owner.admin,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'm', scope: 'mcp' }),
    });
    const { passed } = await untilRefused(w, token.body.token);
    expect(passed).toBe(5);
  });
});

describe('worker rate limiting: Durable Object takeAll is atomic over a batch', () => {
  const SECRET = randomSecret();
  let w: WorkerHarness;
  it('a refused batch charges nothing beyond the first unit', async () => {
    w = await startWorker({
      LB_BOOTSTRAP_SECRET: SECRET,
      LB_RATE_LIMITER: 'durable-object',
      LB_RATE_LIMIT_PER_MINUTE: '5',
    });
    try {
      const owner = await bootstrapOwner(w, SECRET);
      const t = await extraToken(w, owner, 't');
      // Request unit (1) passes; the other 5 calls of the batch (5 more) do not fit in the 4 units left: refused whole.
      const batch = await call(w, t, [1, 2, 3, 4, 5, 6].map(toolCall));
      expect(batch.status).toBe(429);
      // Nothing of the refused part was taken: 4 units remain.
      for (let i = 0; i < 4; i++) expect((await call(w, t)).status).toBe(404);
      expect((await call(w, t)).status).toBe(429);
    } finally {
      await w.close();
    }
  });
});
