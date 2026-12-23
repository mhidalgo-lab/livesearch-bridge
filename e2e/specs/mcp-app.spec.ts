// SPDX-License-Identifier: Apache-2.0
// The MCP Apps view (ADR-0025) in a real browser: a stand-in host puts the document in a sandboxed iframe with the CSP
// the specification makes a host apply by default, and posts results of the real tools over the hostile fake upstream.
import AxeBuilder from '@axe-core/playwright';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { expect, type Frame, type Page, test } from '@playwright/test';
import { buildMcpServer, CORE_TOOLS, VIEW_HTML } from '../../packages/core/src/index.ts';
import { FakeLiveSearch, testContext } from '../../packages/core/test/harness/index.ts';
import { modernRpc } from '../../packages/core/test/harness/modern.ts';

const POISON = '<img src=x onerror="window.pwned=1"><script>window.pwned=2</script>';
const HOST_CSP =
  "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; media-src 'self' data:; connect-src 'none'";

async function result(name: string, args: Record<string, unknown>): Promise<unknown> {
  const fake = new FakeLiveSearch({ poison: POISON });
  const handler = createMcpHandler(
    () => buildMcpServer({ tools: CORE_TOOLS, contextFor: () => testContext({ fetch: fake.fetch }) }),
    { legacy: 'stateless' },
  );
  const rpc = modernRpc((request) => handler.fetch(request));
  const answer = (await rpc('tools/call', { name, arguments: args }, {})).result;
  expect(answer.isError).not.toBe(true);
  return answer;
}

/** A host page: answers ui/initialize, keeps what the view sends, and posts tool results into it. */
async function open(page: Page, theme: 'light' | 'dark'): Promise<Frame> {
  const requests: string[] = [];
  page.on('request', (r) => requests.push(r.url()));
  await page.setContent('<!DOCTYPE html><html lang="en"><title>host</title><body></body>');
  await page.evaluate(
    ([html, csp, hostTheme]) => {
      const w = window as unknown as { seen: Array<{ method?: string; id?: number }> };
      w.seen = [];
      const frame = document.createElement('iframe');
      frame.title = 'view';
      frame.style.cssText = 'width:700px;height:500px';
      frame.setAttribute('sandbox', 'allow-scripts');
      window.addEventListener('message', (e) => {
        if (e.source !== frame.contentWindow) return;
        w.seen.push(e.data);
        if (e.data.method === 'ui/initialize') {
          frame.contentWindow?.postMessage(
            { jsonrpc: '2.0', id: e.data.id, result: { hostContext: { theme: hostTheme } } },
            '*',
          );
        }
      });
      frame.srcdoc = (html as string).replace(
        '<head>',
        `<head><meta http-equiv="Content-Security-Policy" content="${csp}">`,
      );
      document.body.appendChild(frame);
    },
    [VIEW_HTML, HOST_CSP, theme],
  );
  await expect
    .poll(() =>
      page.evaluate(() =>
        (window as unknown as { seen: Array<{ method?: string }> }).seen.map((m) => m.method),
      ),
    )
    .toContain('ui/notifications/initialized');
  expect(requests.filter((u) => !u.startsWith('about:'))).toEqual([]);
  const frame = page.frames()[1];
  if (frame === undefined) throw new Error('no view frame');
  return frame;
}

const post = (page: Page, params: unknown) =>
  page.evaluate((p) => {
    document
      .querySelector('iframe')
      ?.contentWindow?.postMessage(
        { jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: p },
        '*',
      );
  }, params);

/** Upstream text is text: no element was made from it and nothing ran. */
async function inert(frame: Frame): Promise<void> {
  expect(await frame.locator('img, script:not(:first-of-type), a, iframe').count()).toBeLessThanOrEqual(1);
  expect(await frame.locator('#view img, #view script').count()).toBe(0);
  expect(await frame.evaluate(() => (window as unknown as { pwned?: number }).pwned)).toBeUndefined();
}

const CASES: Array<[string, Record<string, unknown>, string]> = [
  ['get_facets', {}, 'Products'],
  ['compare_search_scopes', { compare: [{}, { scope: 'wholesale' }] }, 'Position of each SKU'],
  [
    'check_search_queries',
    { queries: [{ phrase: 'tent', expect_skus: ['TENT-2P', 'NOPE'] }, { phrase: POISON }] },
    'Expected SKUs',
  ],
];

for (const theme of ['light', 'dark'] as const) {
  for (const [name, args, heading] of CASES) {
    test(`draws ${name} as text, accessibly, in ${theme}`, async ({ page }) => {
      const frame = await open(page, theme);
      await post(page, await result(name, args));
      await expect(frame.locator('#view')).toContainText(heading);
      expect(await frame.locator('table').count()).toBeGreaterThan(0);
      expect(await frame.locator('html').getAttribute('data-theme')).toBe(theme);
      await inert(frame);
      // The bars are sized through the CSSOM, which the strict style-src allows.
      const widths = await frame
        .locator('.fill')
        .evaluateAll((all) => all.map((e) => e.getBoundingClientRect().width));
      expect(widths.some((w) => w > 0)).toBe(true);
      const axe = await new AxeBuilder({ page }).analyze();
      expect(
        axe.violations.filter((v) => !['region', 'page-has-heading-one', 'landmark-one-main'].includes(v.id)),
      ).toEqual([]);
      // Every table can be reached with the keyboard.
      await frame.locator('[role=region]').first().focus();
      expect(await frame.evaluate(() => document.activeElement?.getAttribute('role'))).toBe('region');
    });
  }
}

test('upstream markup is shown as characters, and other messages are ignored', async ({ page }) => {
  const frame = await open(page, 'light');
  await post(page, {
    structuredContent: { items: [{ attribute: POISON, facet: POISON, value: POISON, count: 3 }] },
  });
  await expect(frame.locator('h2')).toHaveText(POISON);
  await expect(frame.locator('td').first()).toHaveText(POISON);
  await inert(frame);
  // From the view itself (not the host), malformed, or not JSON-RPC: ignored.
  await frame.evaluate(() => {
    window.postMessage({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: {} }, '*');
  });
  await page.evaluate(() => {
    const view = document.querySelector('iframe')?.contentWindow;
    view?.postMessage('hello', '*');
    view?.postMessage({ method: 'ui/notifications/tool-result', params: {} }, '*');
    view?.postMessage({ jsonrpc: '2.0', method: 'ui/resource-teardown', id: 7, params: {} }, '*');
  });
  await expect
    .poll(() =>
      page.evaluate(() => (window as unknown as { seen: Array<{ id?: number }> }).seen.map((m) => m.id)),
    )
    .toContain(7);
  await expect(frame.locator('h2')).toHaveText(POISON);
  await post(page, { isError: true, content: [] });
  await expect(frame.locator('#view')).toContainText('nothing to draw');
});
