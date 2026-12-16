// SPDX-License-Identifier: Apache-2.0
// The test object every spec imports. It adds
//   server       one throwaway server per worker (with the owner already bound through the real flow),
//   tokenServer  the same with LB_PANEL_TOKEN_SIGNIN=on (started only by the specs that ask for it),
//   page         the usual page, which also fails its test on any Content-Security-Policy violation the browser reports.
import { test as base, expect } from '@playwright/test';
import { completeSetup } from './helpers.ts';
import { startServer, type TestServer } from './server.ts';

// Runs in every page before its own scripts (Playwright injects it through the protocol, not as a page script, so the
// page's CSP does not apply to it). The panel itself ships no inline script.
const REPORT_CSP = `document.addEventListener('securitypolicyviolation', (e) => {
  console.error('CSP-VIOLATION ' + e.violatedDirective + ' blocked=' + e.blockedURI + ' at=' + e.documentURI);
});`;

interface Fixtures {
  page: import('@playwright/test').Page;
}
interface WorkerFixtures {
  server: TestServer;
  tokenServer: TestServer;
}

async function ownedServer(
  options: Parameters<typeof startServer>[0],
  browser: import('@playwright/test').Browser,
) {
  const server = await startServer(options);
  const context = await browser.newContext();
  try {
    await completeSetup(await context.newPage(), server);
  } finally {
    await context.close();
  }
  return server;
}

export const test = base.extend<Fixtures, WorkerFixtures>({
  server: [
    async ({ browser }, use) => {
      const server = await ownedServer({}, browser);
      await use(server);
      expect(server.logs(), 'the server log must not hold a credential').not.toMatch(
        /lb[st]_[A-Za-z0-9_-]{20,}/,
      );
      await server.stop();
    },
    { scope: 'worker' },
  ],
  tokenServer: [
    async ({ browser }, use) => {
      const server = await ownedServer({ tokenSignIn: true }, browser);
      await use(server);
      await server.stop();
    },
    { scope: 'worker' },
  ],
  page: async ({ page }, use) => {
    const violations: string[] = [];
    await page.context().addInitScript(REPORT_CSP);
    page.on('console', (m) => {
      const t = m.text();
      if (m.type() === 'error' && (t.includes('CSP-VIOLATION') || t.includes('Content Security Policy'))) {
        violations.push(t);
      }
    });
    await use(page);
    expect(violations, 'Content-Security-Policy violations reported by the browser').toEqual([]);
  },
});

export { expect };
