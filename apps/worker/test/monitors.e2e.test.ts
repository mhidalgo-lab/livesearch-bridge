// SPDX-License-Identifier: Apache-2.0
// Search quality monitors (ADR-0022) on the built Worker: the second cron trigger runs one due monitor per tick on the
// Free plan, on D1, and the hourly trigger runs none.
import { seal } from '@livesearch-bridge/auth';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { FAKE_API_KEY, FAKE_ENVIRONMENT_ID, FAKE_STORE } from '../../../packages/core/test/harness/index.ts';
import { noAudit } from '../../../packages/http-app/test/common.ts';
import { removeBundle, startWorker } from './harness.ts';

afterAll(removeBundle);
vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });

describe('scheduled: monitors', () => {
  it('runs on its own trigger, one per tick on Free', async () => {
    const w = await startWorker();
    try {
      await w.storage.migrate();
      const now = Date.now() - 1000;
      await w.storage.createCredential(
        {
          id: 'cr',
          name: 'cr',
          kind: 'storefront-key',
          sealed: await seal(w.ring, 'storefront-key', 'cr', FAKE_API_KEY),
          hint: '0001',
          status: 'unknown',
          statusCode: null,
          checkedAt: null,
          createdAt: now,
          updatedAt: now,
        },
        noAudit(),
      );
      await w.storage.createScope(
        {
          id: 'sc',
          name: 'shop',
          config: JSON.stringify({
            environment: 'production',
            api: 'catalog-service',
            environmentId: FAKE_ENVIRONMENT_ID,
            ...FAKE_STORE,
            customerGroup: '0',
          }),
          credentialId: 'cr',
          createdAt: now,
          updatedAt: now,
        },
        noAudit(),
      );
      await w.storage.createWorkspace(
        {
          id: 'ws',
          name: 'shop',
          mode: 'stored',
          groups: ['core', 'search'],
          tools: null,
          callBudget: 8,
          dailyQuota: 100,
          defaultScope: null,
          memberScopes: false,
          disabledAt: null,
          createdAt: now,
          updatedAt: now,
        },
        ['sc'],
        noAudit(),
      );
      for (const id of ['m1', 'm2']) {
        await w.storage.monitors.create(
          {
            id,
            workspaceId: 'ws',
            scopeId: 'sc',
            scopeName: 'shop',
            name: id,
            intervalMinutes: 60,
            input: JSON.stringify({ queries: [{ phrase: 'tent', expect_skus: ['TENT-2P'] }] }),
            rules: '{}',
            enabled: true,
            pausedReason: null,
            webhookHost: null,
            sealed: null,
            revision: 1,
            inputRevision: 1,
            state: '{"queries":[]}',
            lastStatus: null,
            lastRunAt: null,
            nextRunAt: now,
            createdBy: null,
            createdAt: now,
            updatedAt: now,
          },
          noAudit().audit,
          { perWorkspace: 20, total: 100 },
        );
      }
      const stored = async () =>
        (await Promise.all(['m1', 'm2'].map((id) => w.storage.monitors.runs(id, 10)))).flat();
      expect((await w.scheduled()).outcome).toBe('ok');
      expect(await stored()).toEqual([]);
      expect((await w.scheduled('*/5 * * * *')).outcome).toBe('ok');
      expect(await stored()).toHaveLength(1);
      await w.scheduled('*/5 * * * *');
      await w.scheduled('*/5 * * * *');
      expect((await stored()).map((r) => r.status)).toEqual(['ok', 'ok']);
      expect(w.fake.requests).toHaveLength(2);
    } finally {
      await w.close();
    }
  });
});
