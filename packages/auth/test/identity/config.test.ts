// SPDX-License-Identifier: Apache-2.0
// The identity settings (ADR-0017): what starts, what fails and how the failure is worded.
import { describe, expect, it } from 'vitest';
import {
  createIdentityProviders,
  IdentityConfigError,
  identityHosts,
  identitySettingsFromEnv,
  parsePublicUrl,
} from '../../src/index.ts';

const BASE = { LB_PUBLIC_URL: 'https://bridge.example.test' };
const GOOGLE = { LB_GOOGLE_CLIENT_ID: 'gid', LB_GOOGLE_CLIENT_SECRET: `gs-${crypto.randomUUID()}` };

function failure(env: Record<string, string>, options?: { allowLoopbackIdp?: boolean }): IdentityConfigError {
  try {
    identitySettingsFromEnv(env, options);
  } catch (error) {
    if (error instanceof IdentityConfigError) return error;
    throw error;
  }
  throw new Error('expected a configuration error');
}

describe('identitySettingsFromEnv', () => {
  it('has OAuth off by default, with the public origin as issuer', () => {
    const s = identitySettingsFromEnv({ ...BASE, ...GOOGLE });
    expect(s?.oauth).toEqual({
      enabled: false,
      issuer: 'https://bridge.example.test',
      metadataHosts: [],
      allowLoopbackMetadata: false,
    });
  });

  it('reads LB_OAUTH and the client metadata hosts (ADR-0019)', () => {
    const s = identitySettingsFromEnv({
      ...BASE,
      ...GOOGLE,
      LB_OAUTH: 'ON',
      LB_OAUTH_CLIENT_METADATA_HOSTS: 'client.example.com, apps.example.org:8443,client.example.com',
    });
    expect(s?.oauth).toMatchObject({
      enabled: true,
      metadataHosts: ['client.example.com', 'apps.example.org:8443'],
    });
    const any = identitySettingsFromEnv({
      ...BASE,
      ...GOOGLE,
      LB_OAUTH: 'on',
      LB_OAUTH_CLIENT_METADATA_HOSTS: '*',
    });
    expect(any?.oauth.metadataHosts).toBe('any');
    expect(any?.warnings.join(' ')).toMatch(/LB_OAUTH_CLIENT_METADATA_HOSTS=\*/);
    const none = identitySettingsFromEnv({ ...BASE, ...GOOGLE, LB_OAUTH: 'on' });
    expect(none?.warnings.join(' ')).toMatch(/dynamic registration/);
    const test = identitySettingsFromEnv({ ...BASE, ...GOOGLE, LB_OAUTH: 'on' }, { allowLoopbackIdp: true });
    expect(test?.oauth.allowLoopbackMetadata).toBe(true);
  });

  it('refuses OAuth without the panel, and bad OAuth values, naming the setting', () => {
    expect(failure({ LB_OAUTH: 'on' }).variable).toBe('LB_OAUTH');
    expect(failure({ ...BASE, LB_OAUTH: 'on' }).variable).toBe('LB_OAUTH');
    expect(failure({ ...GOOGLE, LB_OAUTH: 'on' }).variable).toBe('LB_PUBLIC_URL');
    expect(failure({ ...BASE, ...GOOGLE, LB_OAUTH: 'yes' }).variable).toBe('LB_OAUTH');
    for (const hosts of [
      '*,client.example.com',
      'Client.example.com',
      'https://c.example',
      'c.example/x',
      'c.example:0',
      'c.example:70000',
      'a b',
    ]) {
      const e = failure({ ...BASE, ...GOOGLE, LB_OAUTH: 'on', LB_OAUTH_CLIENT_METADATA_HOSTS: hosts });
      expect(e.variable, hosts).toBe('LB_OAUTH_CLIENT_METADATA_HOSTS');
      expect(e.message).not.toContain(hosts);
    }
    expect(
      failure({ ...BASE, ...GOOGLE, LB_OAUTH_CLIENT_METADATA_HOSTS: 'client.example.com' }).variable,
    ).toBe('LB_OAUTH_CLIENT_METADATA_HOSTS');
    const many = Array.from({ length: 51 }, (_, i) => `h${i}.example.com`).join(',');
    expect(
      failure({ ...BASE, ...GOOGLE, LB_OAUTH: 'on', LB_OAUTH_CLIENT_METADATA_HOSTS: many }).variable,
    ).toBe('LB_OAUTH_CLIENT_METADATA_HOSTS');
  });

  it('is off without a provider or token sign-in, even with LB_PUBLIC_URL', () => {
    expect(identitySettingsFromEnv({})).toBeNull();
    expect(identitySettingsFromEnv(BASE)).toBeNull();
  });

  it('reads Google, GitHub, Access and OIDC, with defaults', () => {
    const s = identitySettingsFromEnv({
      ...BASE,
      ...GOOGLE,
      LB_GOOGLE_HOSTED_DOMAIN: 'Example.Test',
      LB_GITHUB_CLIENT_ID: 'ghid',
      LB_GITHUB_CLIENT_SECRET: 'ghs',
      LB_CF_ACCESS_TEAM: 'Acme',
      LB_CF_ACCESS_AUD: 'a'.repeat(64),
      LB_OIDC_ISSUER: 'https://login.example.test',
      LB_OIDC_CLIENT_ID: 'oid',
      LB_OIDC_CLIENT_SECRET: 'os',
      LB_OIDC_LABEL: 'Company login',
    });
    expect(s?.providers.map((p) => p.kind)).toEqual(['google', 'github', 'oidc', 'cf-access']);
    expect(s?.providers[0]).toMatchObject({ hostedDomain: 'example.test' });
    expect(s?.providers[2]).toMatchObject({ label: 'Company login' });
    expect(s?.providers[3]).toMatchObject({ team: 'acme' });
    expect(s?.publicUrl).toBe('https://bridge.example.test');
    expect(s?.tokenSignIn).toBe(false);
    expect(s?.policy.autoProvision).toBe('off');
    expect(s?.sessionTimeouts).toEqual({ idleMs: 30 * 60_000, absoluteMs: 12 * 3_600_000 });
  });

  it('turns the panel on with token sign-in alone, and warns', () => {
    const s = identitySettingsFromEnv({ ...BASE, LB_PANEL_TOKEN_SIGNIN: 'on' });
    expect(s?.providers).toEqual([]);
    expect(s?.tokenSignIn).toBe(true);
    expect(s?.warnings.join(' ')).toMatch(/LB_PANEL_TOKEN_SIGNIN/);
  });

  it('names the setting when a provider is configured in part', () => {
    expect(failure({ ...BASE, LB_GOOGLE_CLIENT_ID: 'x' }).variable).toBe('LB_GOOGLE_CLIENT_SECRET');
    expect(failure({ ...BASE, LB_GOOGLE_CLIENT_SECRET: 'x' }).variable).toBe('LB_GOOGLE_CLIENT_ID');
    expect(failure({ ...BASE, LB_GITHUB_CLIENT_ID: 'x' }).variable).toBe('LB_GITHUB_CLIENT_SECRET');
    expect(failure({ ...BASE, LB_OIDC_CLIENT_ID: 'x', LB_OIDC_CLIENT_SECRET: 'y' }).variable).toBe(
      'LB_OIDC_ISSUER',
    );
    expect(failure({ ...BASE, LB_OIDC_ISSUER: 'https://i.example.test' }).variable).toBe('LB_OIDC_CLIENT_ID');
    expect(failure({ ...BASE, LB_CF_ACCESS_TEAM: 'acme' }).variable).toBe('LB_CF_ACCESS_AUD');
    expect(failure({ ...BASE, LB_CF_ACCESS_AUD: 'a'.repeat(64) }).variable).toBe('LB_CF_ACCESS_TEAM');
    expect(failure({ ...BASE, LB_GOOGLE_HOSTED_DOMAIN: 'example.test' }).variable).toBe(
      'LB_GOOGLE_CLIENT_ID',
    );
  });

  it('never repeats a secret in an error', () => {
    const secret = `leak-${crypto.randomUUID()}`;
    const e = failure({ ...BASE, LB_GOOGLE_CLIENT_SECRET: secret });
    expect(e.message).not.toContain(secret);
  });

  it('needs LB_PUBLIC_URL once a provider is set, and only an origin', () => {
    expect(failure(GOOGLE).variable).toBe('LB_PUBLIC_URL');
    for (const bad of [
      'http://bridge.example.test',
      'https://bridge.example.test/path',
      'https://u:p@bridge.example.test',
      'https://bridge.example.test/?q=1',
      'ftp://bridge.example.test',
      'nonsense',
    ]) {
      expect(failure({ ...GOOGLE, LB_PUBLIC_URL: bad }).variable, bad).toBe('LB_PUBLIC_URL');
    }
    expect(identitySettingsFromEnv({ ...GOOGLE, LB_PUBLIC_URL: 'http://localhost:8787' })?.publicUrl).toBe(
      'http://localhost:8787',
    );
    expect(parsePublicUrl('https://Bridge.Example.test/')).toBe('https://bridge.example.test');
  });

  it('refuses auto-provisioning without an allowlist', () => {
    expect(failure({ ...BASE, ...GOOGLE, LB_LOGIN_AUTO_PROVISION: 'member' }).variable).toBe(
      'LB_LOGIN_AUTO_PROVISION',
    );
    const s = identitySettingsFromEnv({
      ...BASE,
      ...GOOGLE,
      LB_LOGIN_AUTO_PROVISION: 'member',
      LB_LOGIN_ALLOW_DOMAINS: '@Example.test',
    });
    expect(s?.policy).toMatchObject({ autoProvision: 'member', domains: ['example.test'] });
    expect(
      failure({ ...BASE, ...GOOGLE, LB_LOGIN_AUTO_PROVISION: 'admin', LB_LOGIN_ALLOW_DOMAINS: 'a.test' })
        .variable,
    ).toBe('LB_LOGIN_AUTO_PROVISION');
  });

  it('refuses an allowlist without a provider, and invalid entries', () => {
    expect(failure({ ...BASE, LB_LOGIN_ALLOW_EMAILS: 'ann@example.test' }).variable).toBe(
      'LB_LOGIN_ALLOW_EMAILS',
    );
    expect(failure({ ...BASE, ...GOOGLE, LB_LOGIN_ALLOW_EMAILS: 'not-an-email' }).variable).toBe(
      'LB_LOGIN_ALLOW_EMAILS',
    );
    expect(failure({ ...BASE, ...GOOGLE, LB_LOGIN_ALLOW_DOMAINS: 'bad domain' }).variable).toBe(
      'LB_LOGIN_ALLOW_DOMAINS',
    );
  });

  it('checks token sign-in, session timeouts and the OIDC issuer', () => {
    expect(failure({ ...BASE, ...GOOGLE, LB_PANEL_TOKEN_SIGNIN: 'yes' }).variable).toBe(
      'LB_PANEL_TOKEN_SIGNIN',
    );
    expect(failure({ ...BASE, ...GOOGLE, LB_SESSION_IDLE_MINUTES: '2' }).variable).toBe(
      'LB_SESSION_IDLE_MINUTES',
    );
    expect(failure({ ...BASE, ...GOOGLE, LB_SESSION_MAX_HOURS: '0' }).variable).toBe('LB_SESSION_MAX_HOURS');
    expect(
      failure({ ...BASE, ...GOOGLE, LB_SESSION_IDLE_MINUTES: '180', LB_SESSION_MAX_HOURS: '2' }).variable,
    ).toBe('LB_SESSION_IDLE_MINUTES');
    const oidc = { LB_OIDC_CLIENT_ID: 'o', LB_OIDC_CLIENT_SECRET: 's' };
    expect(failure({ ...BASE, ...oidc, LB_OIDC_ISSUER: 'http://127.0.0.1:9000' }).variable).toBe(
      'LB_OIDC_ISSUER',
    );
    expect(
      identitySettingsFromEnv(
        { ...BASE, ...oidc, LB_OIDC_ISSUER: 'http://127.0.0.1:9000' },
        { allowLoopbackIdp: true },
      )?.providers[0],
    ).toMatchObject({ kind: 'oidc' });
    expect(
      identitySettingsFromEnv({
        ...BASE,
        ...GOOGLE,
        LB_SESSION_IDLE_MINUTES: '15',
        LB_SESSION_MAX_HOURS: '8',
      })?.sessionTimeouts,
    ).toEqual({ idleMs: 15 * 60_000, absoluteMs: 8 * 3_600_000 });
  });
});

describe('identityHosts', () => {
  it('lists only the hosts of the configured providers', () => {
    const s = identitySettingsFromEnv({
      ...BASE,
      ...GOOGLE,
      LB_GITHUB_CLIENT_ID: 'a',
      LB_GITHUB_CLIENT_SECRET: 'b',
      LB_CF_ACCESS_TEAM: 'acme',
      LB_CF_ACCESS_AUD: 'a'.repeat(64),
      LB_OIDC_ISSUER: 'https://login.example.test:8443',
      LB_OIDC_CLIENT_ID: 'o',
      LB_OIDC_CLIENT_SECRET: 's',
    });
    expect(identityHosts(s as NonNullable<typeof s>).sort()).toEqual(
      [
        'accounts.google.com',
        'oauth2.googleapis.com',
        'www.googleapis.com',
        'github.com',
        'api.github.com',
        'acme.cloudflareaccess.com',
        'login.example.test:8443',
      ].sort(),
    );
    const only = identitySettingsFromEnv({ ...BASE, ...GOOGLE });
    expect(identityHosts(only as NonNullable<typeof only>)).not.toContain('github.com');
    expect(createIdentityProviders(s as NonNullable<typeof s>).map((p) => p.id)).toEqual([
      'google',
      'github',
      'oidc',
      'cf-access',
    ]);
  });
});
