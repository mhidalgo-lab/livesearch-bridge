// SPDX-License-Identifier: Apache-2.0
import { Secret } from '@livesearch-bridge/core';
import { afterEach, describe, expect, it } from 'vitest';
import {
  eventually,
  FAKE_ENVIRONMENT_ID,
  noAudit,
  type Target,
  type TargetHarness,
  type TargetOptions,
  text,
} from './common.ts';

export const KEY_A = 'lb-test-passthrough-key-aaaa-0001';
export const KEY_B = 'lb-test-passthrough-key-bbbb-0002';

export function headers(key: string, extra: Record<string, string> = {}): Record<string, string> {
  return { 'LB-Api-Key': key, 'LB-Environment-Id': FAKE_ENVIRONMENT_ID, ...extra };
}

/** The pass-through workspace cases against one target. */
export function definePassthroughSuite(target: Target): void {
  describe(`${target.name}: pass-through`, () => {
    let h: TargetHarness;
    afterEach(() => h.close());

    async function setup(options: TargetOptions = {}): Promise<string> {
      h = await target.make(options);
      const token = await h.addUser('u1');
      // The workspace also has a stored scope and credential: a pass-through request must never use them.
      await h.addWorkspace('open', 'u1', { mode: 'pass-through' });
      await h.addWorkspace('stored', 'u1');
      return token;
    }

    describe('pass-through workspaces', () => {
      it('uses the key and scope of the request, never the stored credential', async () => {
        const token = await setup();
        const client = await h.connect('open', token, 'legacy', headers(KEY_A));
        const result = await client.callTool({ name: 'search_products', arguments: { phrase: 'tent' } });
        expect(text(result)).toMatch(/2 product\(s\) match/);
        expect(h.upstreamKeys.length).toBeGreaterThan(0);
        expect(new Set(h.upstreamKeys)).toEqual(new Set([KEY_A]));
        expect(h.upstreamKeys).not.toContain('lb-test-public-api-key-0001');
      });

      it('applies the scope headers and defaults', async () => {
        const token = await setup();
        const client = await h.connect(
          'open',
          token,
          'legacy',
          headers(KEY_A, { 'LB-Store-View-Code': 'default', 'LB-Customer-Group': '2' }),
        );
        await client.callTool({ name: 'search_products', arguments: { phrase: 'tent' } });
        const sent = h.fake.requests[0]?.headers;
        expect(sent?.['magento-environment-id']).toBe(FAKE_ENVIRONMENT_ID);
        expect(sent?.['magento-store-view-code']).toBe('default');
        expect(sent?.['magento-website-code']).toBe('base');
      });

      it('answers 400 naming the header, never the value', async () => {
        const token = await setup();
        const cases: Array<[Record<string, string>, string]> = [
          [{ 'LB-Environment-Id': FAKE_ENVIRONMENT_ID }, 'LB-Api-Key'],
          [{ 'LB-Api-Key': KEY_A }, 'LB-Environment-Id'],
          [headers('short'), 'LB-Api-Key'],
          [headers(KEY_A, { 'LB-Environment-Id': 'bad id with spaces' }), 'LB-Environment-Id'],
          [headers(KEY_A, { 'LB-Environment': 'staging-secret' }), 'LB-Environment'],
          [headers(KEY_A, { 'LB-Api': 'optimizer' }), 'LB-Api'],
          [headers(KEY_A, { 'LB-Store-Code': 'x y' }), 'LB-Store-Code'],
          [headers(KEY_A, { 'LB-Customer-Group': 'abc' }), 'LB-Customer-Group'],
        ];
        for (const [hdrs, name] of cases) {
          const res = await h.request('/mcp/open', {
            method: 'POST',
            token,
            headers: {
              'content-type': 'application/json',
              accept: 'application/json, text/event-stream',
              ...hdrs,
            },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
          });
          expect(res.status).toBe(400);
          const body = (await res.json()) as { error: { code: string; message: string } };
          expect(body.error.code).toBe('LB_INPUT_INVALID');
          expect(body.error.message).toContain(name);
          for (const v of Object.values(hdrs))
            if (v !== FAKE_ENVIRONMENT_ID) expect(JSON.stringify(body)).not.toContain(v);
        }
      });

      it('still needs a device token', async () => {
        await setup();
        const res = await h.request('/mcp/open', {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...headers(KEY_A) },
          body: '{}',
        });
        expect(res.status).toBe(401);
      });

      it('audits the key fingerprint prefix only, and never logs or stores the key', async () => {
        const token = await setup();
        const client = await h.connect('open', token, 'legacy', headers(KEY_A));
        await client.callTool({ name: 'search_products', arguments: { phrase: 'tent' } });
        const rows = await eventually(async () => {
          const r = await h.storage.queryAudit({ action: 'tool' });
          return r.length > 0 ? r : undefined;
        });
        const fingerprint = (await new Secret(KEY_A).fingerprint()).slice(0, 8);
        expect(rows[0]?.keyFingerprint).toBe(fingerprint);
        expect(rows[0]?.keyFingerprint).toMatch(/^[0-9a-f]{8}$/);
        expect(rows[0]?.scopes).toEqual(['pass-through']);
        expect(JSON.stringify(rows)).not.toContain(KEY_A);
        expect(h.logLines.join('\n')).not.toContain(KEY_A);
      });

      it('never shares a response cache entry between two keys', async () => {
        const token = await setup({ cache: true });
        const call = async (key: string) => {
          const client = await h.connect('open', token, 'legacy', headers(key));
          await client.callTool({ name: 'search_products', arguments: { phrase: 'tent' } });
        };
        await call(KEY_A);
        const afterA = h.fake.requests.length;
        await call(KEY_A);
        expect(h.fake.requests.length).toBe(afterA);
        await call(KEY_B);
        expect(h.fake.requests.length).toBeGreaterThan(afterA);
        expect(h.upstreamKeys).toContain(KEY_B);
      });

      it('is not used by a stored workspace: LB-* headers are ignored there', async () => {
        const token = await setup();
        const client = await h.connect(
          'stored',
          token,
          'legacy',
          headers(KEY_A, { 'LB-Environment-Id': 'ffffffff-ffff' }),
        );
        const result = await client.callTool({ name: 'search_products', arguments: { phrase: 'tent' } });
        expect(text(result)).toMatch(/2 product\(s\) match/);
        expect(h.upstreamKeys).not.toContain(KEY_A);
      });

      it('counts against the workspace quota like any other call', async () => {
        const token = await setup();
        await h.storage.updateWorkspace('ws_open', { dailyQuota: 1 }, h.clock.now(), noAudit());
        const client = await h.connect('open', token, 'legacy', headers(KEY_A));
        await client.callTool({ name: 'search_products', arguments: { phrase: 'tent' } });
        const refused = await client.callTool({ name: 'search_products', arguments: { phrase: 'jacket' } });
        expect(text(refused)).toMatch(/^LB_BUDGET_EXHAUSTED/);
      });
    });
  });
}
