// SPDX-License-Identifier: Apache-2.0
// `/admin/monitors`: phrases, names and SKUs are untrusted text, and a webhook URL never comes back.
import { describe, expect, it } from 'vitest';
import { createAdminUi } from '../src/index.ts';
import { fakeDeps, HOSTILE } from './fake-deps.ts';
import { pageProblems } from './scan.ts';

const monitor = {
  id: 'm1',
  workspaceName: 'shop',
  scope: 'default',
  name: `Top ${HOSTILE}`,
  interval: '1h',
  queries: [{ phrase: HOSTILE }],
  rules: { minResults: true, expectedSkus: true, countChangePercent: null },
  enabled: true,
  pausedReason: null,
  pausedText: null,
  webhookHost: 'hooks.example.com',
  lastStatus: 'regressed',
  lastRunAt: 1,
  nextRunAt: 2,
  regressions: [{ query: 0, rule: 'expected_sku', sku: HOSTILE }],
};

describe('monitor screens', () => {
  it('escapes stored text on the list and the detail page', async () => {
    const fake = fakeDeps('admin');
    const ui = createAdminUi(fake.deps);
    fake.answer = { status: 200, body: { items: [monitor], webhookHosts: ['hooks.example.com'] } };
    const list = await (await ui.request('/monitors')).text();
    expect(pageProblems(list)).toEqual([]);
    expect(list).not.toContain('<script>alert');
    fake.answer = { status: 200, body: { ...monitor, items: [] } };
    const detail = await (await ui.request('/monitors/m1')).text();
    expect(pageProblems(detail)).toEqual([]);
    expect(detail).not.toContain('<script>alert');
    expect(detail).toContain('hooks.example.com');
  });

  it('is not for members', async () => {
    const fake = fakeDeps('member');
    const res = await createAdminUi(fake.deps).request('/monitors');
    expect(res.status).toBe(403);
    expect(fake.calls).toEqual([]);
  });
});
