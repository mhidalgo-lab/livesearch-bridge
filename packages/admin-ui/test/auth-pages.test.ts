// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { authPages, safeNext } from '../src/auth-pages.tsx';
import type { AuthProviderLink } from '../src/types.ts';
import { HOSTILE } from './fake-deps.ts';
import { pageProblems } from './scan.ts';

const google: AuthProviderLink = { id: 'google', label: 'Google', kind: 'redirect' };
const access: AuthProviderLink = { id: 'cf-access', label: 'Cloudflare Access', kind: 'header' };
const oidc: AuthProviderLink = { id: 'oidc:acme corp', label: `Acme ${HOSTILE}`, kind: 'redirect' };

const hrefs = (html: string): string[] => [...html.matchAll(/\bhref="([^"]*)"/g)].map((m) => m[1] ?? '');
const forms = (html: string): string[] => html.match(/<form\b[^>]*>[\s\S]*?<\/form>/g) ?? [];

describe('sign-in page', () => {
  const page = (over: Partial<Parameters<typeof authPages.signIn>[0]> = {}) =>
    authPages.signIn({
      requestId: 'req_9',
      providers: [google, access, oidc],
      next: '/admin/users?cursor=a',
      tokenSignIn: false,
      formToken: 'ft_1',
      ...over,
    });

  it('has a button per redirect provider, the Access link and no token form by default', () => {
    const html = page();
    expect(hrefs(html)).toContain('/auth/login/google?next=%2Fadmin%2Fusers%3Fcursor%3Da');
    expect(hrefs(html)).toContain('/auth/login/oidc%3Aacme%20corp?next=%2Fadmin%2Fusers%3Fcursor%3Da');
    expect(hrefs(html)).toContain('/auth/cf-access?next=%2Fadmin%2Fusers%3Fcursor%3Da');
    expect(html).toContain('Continue with Google');
    expect(forms(html).filter((f) => !f.includes('/auth/logout'))).toEqual([]);
    expect(html).toContain('req_9');
    expect(pageProblems(html)).toEqual([]);
  });

  it('escapes provider labels', () => {
    const html = page();
    expect(html).not.toContain('<script>alert');
    expect(html).toContain('Acme &lt;script&gt;');
    expect(pageProblems(html)).toEqual([]);
  });

  it('with token sign-in: a POST form to /auth/token with a password field, next and form_token', () => {
    const html = page({ tokenSignIn: true });
    const [form] = forms(html);
    expect(form).toContain('method="post"');
    expect(form).toContain('action="/auth/token"');
    expect(form).toMatch(
      /<input[^>]*type="password"[^>]*name="token"|<input[^>]*name="token"[^>]*type="password"/,
    );
    expect(form).toContain('name="next" value="/admin/users?cursor=a"');
    expect(form).toContain('name="form_token" value="ft_1"');
    expect(form).toContain('autocomplete="off"');
    expect(form).not.toContain('_csrf');
  });

  it('a hostile next is neutralised everywhere it appears', () => {
    for (const next of [
      'https://evil.test/',
      '//evil.test',
      'javascript:alert(1)',
      '/\\evil',
      HOSTILE,
      '/a'.repeat(300),
    ]) {
      const html = page({ next, tokenSignIn: true });
      expect(safeNext(next), next).toBe('/admin');
      for (const href of hrefs(html).filter((h) => h.startsWith('/auth/') && h.includes('?next='))) {
        expect(new URL(href, 'https://h.test').searchParams.get('next'), href).toBe('/admin');
      }
      expect(html).toContain('name="next" value="/admin"');
      expect(pageProblems(html)).toEqual([]);
    }
  });

  it('shows a fixed notice for each reason and none for an unknown one', () => {
    for (const notice of ['signed_out', 'expired', 'denied', 'failed', 'throttled'] as const) {
      expect(page({ notice })).toMatch(/class="flash flash-/);
    }
    expect(page()).not.toContain('class="flash');
    expect(page({ notice: HOSTILE as never })).not.toContain('class="flash');
  });

  it('says so when no method is configured', () => {
    expect(page({ providers: [] })).toContain('No sign-in method is configured');
  });
});

describe('setup page', () => {
  const html = authPages.setup({ requestId: 'req_2', providers: [google, oidc], formToken: 'ft_2' });

  it('posts the code in the body: a password field in a POST form, never in a URL or another attribute', () => {
    const [form] = forms(html);
    expect(form).toContain('method="post"');
    expect(form).toContain('action="/auth/setup"');
    expect(form).toMatch(/type="password"/);
    expect(form).toContain('name="code"');
    expect(form).toContain('autocomplete="off"');
    expect(form).toContain('name="form_token" value="ft_2"');
    expect(html).not.toMatch(/method="get"/i);
    // No link carries a code, and the page has no script that could read one from the address.
    expect(hrefs(html).filter((h) => /code|lbs_/i.test(h))).toEqual([]);
    expect(html).not.toMatch(/location\.(hash|search)/);
    // The input has no value attribute: a code is never put back.
    expect(form).not.toMatch(/name="code"[^>]*value=|value=[^>]*name="code"/);
  });

  it('offers each provider as a radio option, the first checked', () => {
    const [form] = forms(html);
    expect(form).toContain('type="radio"');
    expect(form).toContain('value="google" checked');
    expect(form).toContain('value="oidc:acme corp"');
    expect(form).toContain('Acme &lt;script&gt;');
    expect(form).not.toContain('<script>alert');
  });

  it('shows the two errors with fixed text, and is clean', () => {
    expect(
      authPages.setup({ requestId: 'r', providers: [google], formToken: 'f', error: 'invalid_code' }),
    ).toContain('not valid');
    expect(
      authPages.setup({ requestId: 'r', providers: [google], formToken: 'f', error: 'failed' }),
    ).toContain('did not work');
    expect(pageProblems(html)).toEqual([]);
  });

  it('with no provider there is no way to submit', () => {
    const none = authPages.setup({ requestId: 'r', providers: [], formToken: 'f' });
    expect(none).toContain('No sign-in provider is configured');
    expect(none).not.toContain('type="submit"');
  });

  it('puts the setup code nowhere when the field is the only secret: no other input takes text', () => {
    const inputs = [...(forms(html)[0] ?? '').matchAll(/<input\b[^>]*>/g)].map((m) => m[0]);
    const text = inputs.filter((i) => !/type="(hidden|radio)"/.test(i));
    expect(text.length).toBe(1);
    expect(text[0]).toContain('name="code"');
  });
});

describe('reauth page', () => {
  const props = {
    requestId: 'req_3',
    provider: google,
    next: '/admin/users',
    formToken: 'ft_3',
    tokenSignIn: false,
  };

  it('posts to /auth/reauth with next, provider and form_token, and no token field', () => {
    const html = authPages.reauth(props);
    const [form] = forms(html);
    expect(form).toContain('action="/auth/reauth"');
    expect(form).toContain('method="post"');
    expect(form).toContain('name="next" value="/admin/users"');
    expect(form).toContain('name="provider" value="google"');
    expect(form).toContain('name="form_token" value="ft_3"');
    expect(form).not.toContain('type="password"');
    expect(html).toContain('Continue with Google');
    expect(pageProblems(html)).toEqual([]);
  });

  it('asks for a token again when token sign-in is how the person signed in', () => {
    const html = authPages.reauth({
      ...props,
      provider: { id: 'token', label: 'Admin token', kind: 'token' },
      tokenSignIn: true,
    });
    expect(forms(html)[0]).toMatch(/type="password"/);
    expect(forms(html)[0]).toContain('name="token"');
  });

  it('neutralises a hostile next', () => {
    const html = authPages.reauth({ ...props, next: 'https://evil.test' });
    expect(html).toContain('name="next" value="/admin"');
  });
});

describe('error page', () => {
  it('shows fixed text for the status, the title escaped and the request id', () => {
    const html = authPages.error({ requestId: 'req_4', status: 429, title: HOSTILE });
    expect(html).toContain('Too many requests');
    expect(html).toContain('req_4');
    expect(html).not.toContain('<script>alert');
    expect(pageProblems(html)).toEqual([]);
  });

  it('falls back to the status title when the host gives none', () => {
    expect(authPages.error({ requestId: 'r', status: 404, title: '' })).toContain('Page not found');
  });
});
