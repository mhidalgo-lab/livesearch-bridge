// SPDX-License-Identifier: Apache-2.0
// Headers of every panel page (ADR-0017). The policy is spelled out here, once, as a literal: a test that compared the
// header to the constant it was built from could never fail.
import { describe, expect, it } from 'vitest';
import { createAdminUi } from '../src/app.ts';
import {
  authPageHeaders,
  PERMISSIONS_POLICY,
  UI_CSP,
  UI_CSP_REDIRECT_FORM,
  UI_PAGE_HEADERS,
  UI_PAGE_HEADERS_REDIRECT_FORM,
} from '../src/headers.ts';
import { fakeDeps } from './fake-deps.ts';

const POLICY =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'; require-trusted-types-for 'script'";

describe('the content security policy', () => {
  it('is exactly the ADR-0017 policy', () => {
    expect(UI_CSP).toBe(POLICY);
  });

  it('allows nothing inline or dynamic and nothing from another origin', () => {
    expect(UI_CSP).not.toMatch(/unsafe-inline|unsafe-eval|unsafe-hashes|nonce-|strict-dynamic/);
    expect(UI_CSP).not.toMatch(/\*|https?:|data:|blob:/);
    const directives = Object.fromEntries(
      UI_CSP.split('; ').map((d) => [d.split(' ')[0], d.split(' ').slice(1)]),
    );
    expect(directives['default-src']).toEqual(["'none'"]);
    expect(directives['frame-ancestors']).toEqual(["'none'"]);
    expect(directives['base-uri']).toEqual(["'none'"]);
    expect(directives['require-trusted-types-for']).toEqual(["'script'"]);
    for (const d of ['script-src', 'style-src', 'img-src', 'form-action']) {
      expect(directives[d], d).toEqual(["'self'"]);
    }
  });

  it('the redirecting-form variant drops form-action and nothing else', () => {
    expect(UI_CSP_REDIRECT_FORM).toBe(POLICY.replace("form-action 'self'; ", ''));
    expect(UI_CSP_REDIRECT_FORM).not.toContain('form-action');
  });
});

describe('page headers', () => {
  it('are exactly this set', () => {
    expect({ ...UI_PAGE_HEADERS }).toEqual({
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'same-origin',
      'Content-Security-Policy': POLICY,
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Permissions-Policy': PERMISSIONS_POLICY,
    });
    expect(PERMISSIONS_POLICY).toBe(
      'accelerometer=(), camera=(), geolocation=(), gyroscope=(), magnetometer=(), microphone=(), payment=(), usb=()',
    );
    expect(UI_PAGE_HEADERS_REDIRECT_FORM['Content-Security-Policy']).toBe(UI_CSP_REDIRECT_FORM);
  });

  it('are frozen', () => {
    expect(Object.isFrozen(UI_PAGE_HEADERS)).toBe(true);
    expect(Object.isFrozen(UI_PAGE_HEADERS_REDIRECT_FORM)).toBe(true);
  });

  it('auth pages that post to a redirecting route use the variant', () => {
    expect(authPageHeaders('setup')).toBe(UI_PAGE_HEADERS_REDIRECT_FORM);
    expect(authPageHeaders('reauth')).toBe(UI_PAGE_HEADERS_REDIRECT_FORM);
    expect(authPageHeaders('signIn')).toBe(UI_PAGE_HEADERS);
    expect(authPageHeaders('error')).toBe(UI_PAGE_HEADERS);
  });

  it('every page the panel renders carries them', async () => {
    const ui = createAdminUi(fakeDeps('owner').deps);
    for (const path of ['/', '/account', '/nowhere']) {
      const res = await ui.request(path);
      for (const [k, v] of Object.entries(UI_PAGE_HEADERS))
        expect(res.headers.get(k), `${path} ${k}`).toBe(v);
    }
  });
});
