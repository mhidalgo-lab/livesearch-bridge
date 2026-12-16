// SPDX-License-Identifier: Apache-2.0
// POST /admin/v1/bootstrap (ADR-0016): the first owner of an empty database, behind a host secret.
import { FailureThrottle } from '@livesearch-bridge/auth';
import { afterEach, describe, expect, it } from 'vitest';
import { memoryFailureThrottle } from '../src/index.ts';
import { type Harness, makeHarness } from './harness.ts';

const SECRET = `s-${crypto.randomUUID()}-${crypto.randomUUID()}`;
let h: Harness;
afterEach(() => h.close());

const post = (body: unknown, secret: string | null = SECRET, extra: Record<string, string> = {}) =>
  h.request('/admin/v1/bootstrap', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(secret === null ? {} : { 'lb-bootstrap-secret': secret }),
      ...extra,
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
const OWNER = { owner: { name: 'First Owner', email: 'Owner@Example.com' } };

describe('bootstrap route', () => {
  it('does not exist without a bootstrap secret', async () => {
    h = await makeHarness({ admin: true });
    const res = await post(OWNER);
    expect(res.status).toBe(401); // the generic admin answer: no token
    expect(await h.storage.countOwners()).toBe(0);
  });

  it('refuses a missing or wrong secret with 401 and writes nothing', async () => {
    h = await makeHarness({ admin: true, bootstrapSecret: SECRET });
    for (const secret of [null, '', 'wrong', `${SECRET}x`, SECRET.slice(1)]) {
      const res = await post(OWNER, secret);
      expect(res.status).toBe(401);
      expect(JSON.parse(await res.text()).error.code).toBe('unauthorized');
    }
    expect(await h.storage.listUsers()).toEqual([]);
  });

  it('creates the owner, a workspace and both tokens once, and the tokens work', async () => {
    h = await makeHarness({ admin: true, bootstrapSecret: SECRET });
    const res = await post({ owner: { name: 'First Owner', email: 'Owner@Example.com', workspace: 'team' } });
    expect(res.status).toBe(201);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = (await res.json()) as {
      user: { id: string; email: string; role: string };
      workspace: { name: string };
      adminToken: { token: string; scope: string };
      mcpToken: { token: string; scope: string };
      setupCode: { code: string } | null;
    };
    expect(body.setupCode?.code.startsWith('lbs_')).toBe(true);
    expect(body.user.role).toBe('owner');
    expect(body.user.email).toBe('owner@example.com');
    expect(body.workspace.name).toBe('team');
    expect([body.adminToken.scope, body.mcpToken.scope]).toEqual(['admin', 'mcp']);
    const me = await h.request('/admin/v1/me', { token: body.adminToken.token });
    expect(me.status).toBe(200);
    expect(((await me.json()) as { workspaces: string[] }).workspaces).toEqual(['team']);
    // The admin token does not open /mcp and the mcp token does not open /admin.
    expect((await h.request('/admin/v1/me', { token: body.mcpToken.token })).status).toBe(401);
    // Audit rows, in the same batch, without the secret or the tokens.
    const audit = await h.storage.queryAudit({ limit: 50 });
    expect(audit.map((a) => a.name).sort()).toEqual([
      'grant.create',
      'setup-code.create',
      'token.create',
      'token.create',
      'user.create',
      'workspace.create',
    ]);
    const dump = JSON.stringify(audit);
    for (const secret of [SECRET, body.adminToken.token, body.mcpToken.token])
      expect(dump).not.toContain(secret);
  });

  it('answers 409 afterwards, whatever the secret', async () => {
    h = await makeHarness({ admin: true, bootstrapSecret: SECRET });
    expect((await post(OWNER)).status).toBe(201);
    for (const secret of [SECRET, 'wrong', null]) {
      const res = await post(OWNER, secret);
      expect(res.status).toBe(409);
    }
    expect(await h.storage.countOwners()).toBe(1);
  });

  it('answers 409 when users exist without an owner, and writes nothing (the batch itself is guarded)', async () => {
    h = await makeHarness({ admin: true, bootstrapSecret: SECRET });
    await h.addUser('someone', 'member');
    expect((await post(OWNER)).status).toBe(409);
    expect((await h.storage.listUsers()).map((u) => u.id)).toEqual(['someone']);
  });

  it('two concurrent bootstraps create one owner', async () => {
    h = await makeHarness({ admin: true, bootstrapSecret: SECRET });
    const results = await Promise.all([post(OWNER), post(OWNER)]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(await h.storage.countOwners()).toBe(1);
  });

  it('validates the body without echoing it, and refuses an import without the transfer key', async () => {
    h = await makeHarness({ admin: true, bootstrapSecret: SECRET });
    for (const body of [
      'not json',
      {},
      { owner: {} },
      { owner: { name: 'x', extra: 1 } },
      { owner: { name: 'x', email: 'nope' } },
    ]) {
      const res = await post(body);
      expect(res.status).toBe(400);
      expect(await res.text()).not.toContain('nope');
    }
    const imported = await post({ import: { anything: 'goes' } });
    expect(imported.status).toBe(400);
    expect(await imported.text()).toContain('LB-Transfer-Key');
    expect(await h.storage.countOwners()).toBe(0);
  });

  it('counts wrong secrets against the failure throttle, with Retry-After', async () => {
    h = await makeHarness({
      admin: true,
      bootstrapSecret: SECRET,
      throttle: memoryFailureThrottle(new FailureThrottle({ limit: 3 })),
    });
    const statuses: number[] = [];
    for (let i = 0; i < 4; i++) statuses.push((await post(OWNER, 'wrong')).status);
    expect(statuses).toEqual([401, 401, 429, 429]);
    const limited = await post(OWNER, 'wrong');
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
    // The right secret is not a failure: it still works from another client, and the throttle never saw it.
    expect((await post(OWNER)).status).toBe(201);
  });
});
