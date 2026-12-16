// SPDX-License-Identifier: Apache-2.0
// Shared by every spec: layout and accessibility checks, the security-header check every page must pass, sign-in
// steps, and the screenshot helper behind `pnpm docs:screenshots`.
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import AxeBuilder from '@axe-core/playwright';
import { expect, type Locator, type Page, type Response } from '@playwright/test';
import { OWNER, PROVIDER_LABEL, type TestServer } from './server.ts';

/** The cookie names without a TLS public URL (with one they carry a `__Host-` prefix). */
export const SESSION_COOKIE = 'lb_session';

/** A page whose layout fits the viewport: nothing wider than the screen (WCAG reflow). */
export async function expectNoHorizontalScroll(page: Page): Promise<void> {
  const { overflow, culprits } = await page.evaluate(() => {
    const width = document.documentElement.clientWidth;
    // Elements that reach past the viewport and are not inside a box that scrolls on its own (those are fine).
    const scrolls = (e: Element): boolean =>
      ['auto', 'scroll', 'hidden'].includes(getComputedStyle(e).overflowX);
    const clipped = (e: Element): boolean => {
      for (let a = e.parentElement; a !== null && a !== document.body; a = a.parentElement)
        if (scrolls(a)) return true;
      return false;
    };
    const wide = [...document.body.querySelectorAll('*')].filter(
      (e) => e.getBoundingClientRect().right > width + 0.5 && !clipped(e),
    );
    const innermost = wide.filter((e) => !wide.some((o) => o !== e && e.contains(o)));
    const name = (e: Element): string =>
      `${e.tagName.toLowerCase()}${e.id ? `#${e.id}` : ''}${e.className ? `.${String(e.className).split(' ').join('.')}` : ''}`;
    return {
      overflow: document.documentElement.scrollWidth - width,
      culprits: innermost
        .slice(0, 5)
        .map((e) => `${name(e)} (right ${Math.round(e.getBoundingClientRect().right)} > ${width})`),
    };
  });
  expect(overflow, `horizontal overflow on ${page.url()}: ${culprits.join('; ')}`).toBeLessThanOrEqual(0);
}

/** WCAG 2.1 A and AA rules as a real browser lays the page out (contrast, names, labels, landmarks). */
export async function expectAccessible(page: Page): Promise<void> {
  const result = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
    .analyze();
  const summary = result.violations.map(
    (v) => `${v.id} (${v.impact}): ${v.help}\n${v.nodes.map((n) => `    ${n.target.join(' ')}`).join('\n')}`,
  );
  expect(summary, `accessibility violations on ${page.url()}`).toEqual([]);
}

/**
 * What every HTML page of the panel and of sign-in must answer with (ADR-0017): a closed CSP (scripts, styles and images
 * from our own origin only, no framing, no inline anything, Trusted Types), no sniffing, no framing, no caching.
 */
export function expectSecurityHeaders(response: Response, url = response.url()): void {
  const h = response.headers();
  const csp = h['content-security-policy'] ?? '';
  const at = `on ${url}`;
  for (const directive of [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "require-trusted-types-for 'script'",
  ]) {
    expect(csp, `CSP ${at}`).toContain(directive);
  }
  expect(csp, `CSP ${at}`).not.toMatch(/unsafe-|\*|data:/);
  // Panel pages post only to themselves. (The sign-in pages leave `form-action` out on purpose: see .zap/rules.tsv.)
  if (new URL(url).pathname.startsWith('/admin')) expect(csp, `CSP ${at}`).toContain("form-action 'self'");
  expect(h['x-content-type-options'], at).toBe('nosniff');
  expect(h['x-frame-options'], at).toBe('DENY');
  expect(h['cache-control'], at).toContain('no-store');
  expect(h['referrer-policy'], at).toBe('same-origin');
  expect(h['cross-origin-opener-policy'], at).toBe('same-origin');
  expect(h['permissions-policy'], at).toContain('camera=()');
}

/**
 * Opens a page (a path or a full address) and checks everything that holds for every page: the answer's status and
 * security headers, a layout that fits the viewport, no accessibility violation. (The fixture in `fixtures.ts` also
 * fails the test on any Content-Security-Policy violation the browser reports.)
 */
export async function visit(page: Page, server: TestServer, path: string, status = 200): Promise<Response> {
  const response = await page.goto(path.startsWith('/') ? `${server.base}${path}` : path);
  if (response === null) throw new Error(`no response for ${path}`);
  expect(response.status(), `status of ${path}`).toBe(status);
  expectSecurityHeaders(response);
  await expectNoHorizontalScroll(page);
  await expectAccessible(page);
  return response;
}

/** Binds the owner to the provider account with a fresh setup code, through the real redirect flow. */
export async function completeSetup(page: Page, server: TestServer): Promise<void> {
  await page.goto(`${server.base}/auth/setup`);
  await page.getByLabel('Setup code').fill(server.setupCode());
  await page.getByRole('radio', { name: PROVIDER_LABEL }).check();
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page).toHaveURL(`${server.base}/admin`);
}

/** Signs in from the chooser with the provider's current user. */
export async function signIn(page: Page, server: TestServer): Promise<void> {
  await page.goto(`${server.base}/auth/login`);
  await page.getByRole('link', { name: `Continue with ${PROVIDER_LABEL}` }).click();
  await expect(page).toHaveURL(`${server.base}/admin`);
}

const changedProviders = new Set<TestServer>();

/** Puts the fake provider back to the owner on every server a test changed (the fixtures call it after each test). */
export function restoreProviderUsers(): void {
  for (const server of changedProviders) server.idp.user = { ...OWNER };
  changedProviders.clear();
}

/**
 * Signs in as another person: the fake provider vouches for `person` (their email matches the user an admin added) until
 * the test ends, so a later re-authentication in the same test is theirs too.
 */
export async function signInAs(
  page: Page,
  server: TestServer,
  person: { sub: string; name: string; email: string },
  landing = '/admin',
): Promise<void> {
  changedProviders.add(server);
  server.idp.user = { ...person };
  await page.goto(`${server.base}/auth/login`);
  await page.getByRole('link', { name: `Continue with ${PROVIDER_LABEL}` }).click();
  await expect(page).toHaveURL(`${server.base}${landing}`);
}

let counter = 0;
/** A name that no other test of this run used (lowercase letters, digits and dashes: valid for every panel name field). */
export function uniqueName(prefix: string): string {
  counter += 1;
  return `${prefix}-${Date.now().toString(36).slice(-4)}${counter}`;
}

/** The message bar a redirect after a change shows (success, info or error). */
export const flash = (page: Page): Locator => page.locator('.flash');

/** Opens the disclosure `summary` inside `scope` and presses the real button that confirms the action. */
export async function confirmAction(scope: Locator, summary: string, button: string): Promise<void> {
  await scope.locator('summary').getByText(summary, { exact: true }).click();
  await scope.getByRole('button', { name: button, exact: true }).click();
}

/** After a sensitive change was refused for an old sign-in, the panel sends the person to the provider: go through it. */
export async function reauthenticate(page: Page): Promise<void> {
  await expect(page).toHaveURL(/\/auth\/reauth/);
  await page.getByRole('button', { name: /continue|sign in/i }).click();
}

/** The panel's main navigation links, as `{ label, href }`, from whichever page is open. */
export async function navLinks(page: Page): Promise<{ label: string; href: string }[]> {
  return page
    .getByRole('navigation', { name: 'Main' })
    .getByRole('link')
    .evaluateAll((links) =>
      links.map((a) => ({ label: (a.textContent ?? '').trim(), href: a.getAttribute('href') ?? '' })),
    );
}

// ---------------------------------------------------------------------------------------------- screenshots

export const SCREENSHOT_DIR = join(
  fileURLToPath(new URL('..', import.meta.url)),
  'docs',
  'guide',
  'img',
  'admin',
);
export const SCREENSHOTS_ON = process.env['LB_E2E_SCREENSHOTS'] === '1';

/** What the screenshots show instead of the values that change on every run. */
const FIXED_TIME = '2026-03-14 09:30 UTC';
const FIXED_ID = '0b6f2f1e-3c1d-4a52-9c1e-5d8a7b4e9a10';

/**
 * Saves `docs/guide/img/admin/<name>.png` when `LB_E2E_SCREENSHOTS=1` (a no-op otherwise, so specs can call it freely).
 * Deterministic: the viewport is the project's fixed one, animations are off, and the few values that change on every
 * run (times, session and request ids) are replaced in the DOM first. Names and emails come from the synthetic
 * outdoor-store people in `server.ts`. A screen's spec calls `shot` once per picture the admin guide shows.
 */
export async function shot(page: Page, name: string, options: { fullPage?: boolean } = {}): Promise<void> {
  if (!SCREENSHOTS_ON) return;
  mkdirSync(SCREENSHOT_DIR, { recursive: true });
  await page.evaluate(
    ([time, id]) => {
      for (const t of document.querySelectorAll('time')) t.textContent = time ?? '';
      // Request ids and session ids are UUIDs inside <code>.
      for (const c of document.querySelectorAll('code')) {
        if (/^[0-9a-f]{8}-[0-9a-f]{4}-/.test(c.textContent ?? '')) c.textContent = id ?? '';
      }
    },
    [FIXED_TIME, FIXED_ID],
  );
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({
    path: join(SCREENSHOT_DIR, `${name}.png`),
    fullPage: options.fullPage === true,
    animations: 'disabled',
    caret: 'hide',
    scale: 'css',
  });
}
