// SPDX-License-Identifier: Apache-2.0
// Identity configuration from `LB_*` variables, shared by `livesearch-bridge serve` and the Worker (ADR-0017).
// Validation errors name the variable, never its value. Client secrets are wrapped in `Secret` at once.
import { type Clock, type FetchLike, Secret } from '@livesearch-bridge/core';
import { createCloudflareAccessProvider, isAccessAudience, normalizeAccessTeam } from './cf-access.ts';
import { IdentityConfigError } from './errors.ts';
import { createGitHubProvider } from './github.ts';
import { createGoogleProvider, GOOGLE_HOSTS } from './google.ts';
import { checkEndpoint, isLoopbackHostname } from './http.ts';
import { createOidcProvider } from './oidc.ts';
import type { AutoProvision, LoginPolicy } from './policy.ts';
import {
  checkSessionTimeouts,
  DEFAULT_SESSION_ABSOLUTE_MS,
  DEFAULT_SESSION_IDLE_MS,
  type SessionTimeouts,
} from './session.ts';
import type { IdentityProvider } from './types.ts';

/** Every identity setting; the `*_CLIENT_SECRET` ones are secrets (environment or Worker secret, never `vars`). */
export const IDENTITY_SETTING_NAMES: readonly string[] = Object.freeze([
  'LB_PUBLIC_URL',
  'LB_GOOGLE_CLIENT_ID',
  'LB_GOOGLE_CLIENT_SECRET',
  'LB_GOOGLE_HOSTED_DOMAIN',
  'LB_GITHUB_CLIENT_ID',
  'LB_GITHUB_CLIENT_SECRET',
  'LB_CF_ACCESS_TEAM',
  'LB_CF_ACCESS_AUD',
  'LB_OIDC_ISSUER',
  'LB_OIDC_CLIENT_ID',
  'LB_OIDC_CLIENT_SECRET',
  'LB_OIDC_LABEL',
  'LB_LOGIN_ALLOW_EMAILS',
  'LB_LOGIN_ALLOW_DOMAINS',
  'LB_LOGIN_AUTO_PROVISION',
  'LB_PANEL_TOKEN_SIGNIN',
  'LB_SESSION_IDLE_MINUTES',
  'LB_SESSION_MAX_HOURS',
]);

/** The client secrets that Node also accepts from a 0600 file (`<name>_FILE`). */
export const IDENTITY_SECRET_NAMES: readonly string[] = Object.freeze([
  'LB_GOOGLE_CLIENT_SECRET',
  'LB_GITHUB_CLIENT_SECRET',
  'LB_OIDC_CLIENT_SECRET',
]);

export type IdentityEnv = Readonly<Record<string, string | undefined>>;

export type ProviderSettings =
  | {
      readonly kind: 'google';
      readonly clientId: string;
      readonly clientSecret: Secret;
      readonly hostedDomain?: string;
    }
  | { readonly kind: 'github'; readonly clientId: string; readonly clientSecret: Secret }
  | {
      readonly kind: 'oidc';
      readonly label: string;
      readonly issuer: string;
      readonly clientId: string;
      readonly clientSecret: Secret;
    }
  | { readonly kind: 'cf-access'; readonly team: string; readonly audience: string };

export interface IdentitySettings {
  /** Origin the browser uses (`https://bridge.example.com`); redirect URIs are built from it. */
  readonly publicUrl: string;
  readonly providers: readonly ProviderSettings[];
  readonly policy: LoginPolicy;
  /** `LB_PANEL_TOKEN_SIGNIN=on`: an admin device token may start a session. */
  readonly tokenSignIn: boolean;
  readonly sessionTimeouts: SessionTimeouts;
  /** Startup warnings (never values). */
  readonly warnings: readonly string[];
}

export interface IdentityConfigOptions {
  /** Accept a plain-`http:` loopback `LB_OIDC_ISSUER` (the test endpoint is set: tests only). */
  readonly allowLoopbackIdp?: boolean;
}

const EMAIL_RE = /^[^\s@,]{1,64}@[a-z0-9.-]{1,253}\.[a-z]{2,63}$/;
const DOMAIN_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const CLIENT_ID_RE = /^[\x21-\x7e]{1,512}$/;

const get = (env: IdentityEnv, name: string): string | undefined => {
  const v = env[name]?.trim();
  return v === undefined || v === '' ? undefined : v;
};

const list = (env: IdentityEnv, name: string): string[] =>
  (get(env, name) ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s !== '');

function clientPair(
  env: IdentityEnv,
  idName: string,
  secretName: string,
): { clientId: string; clientSecret: Secret } | undefined {
  const clientId = get(env, idName);
  const secret = get(env, secretName);
  if (clientId === undefined) {
    if (secret !== undefined)
      throw new IdentityConfigError(idName, `${secretName} is set but ${idName} is not.`);
    return undefined;
  }
  if (!CLIENT_ID_RE.test(clientId))
    throw new IdentityConfigError(idName, `${idName} is not a valid client id.`);
  if (secret === undefined) {
    throw new IdentityConfigError(secretName, `${idName} is set but its secret ${secretName} is not.`);
  }
  return { clientId, clientSecret: new Secret(secret) };
}

/** Origin-only URL: https, or http for a loopback host (local `serve`). */
export function parsePublicUrl(value: string): string | null {
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    return null;
  }
  if (u.username !== '' || u.password !== '' || u.search !== '' || u.hash !== '') return null;
  if (u.pathname !== '/' && u.pathname !== '') return null;
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && isLoopbackHostname(u.hostname))) return null;
  return u.origin;
}

function wholeNumber(env: IdentityEnv, name: string, def: number, min: number, max: number): number {
  const raw = get(env, name);
  if (raw === undefined) return def;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new IdentityConfigError(name, `${name} must be a whole number from ${min} to ${max}.`);
  }
  return n;
}

/**
 * Read the identity settings. Returns `null` when the panel is off: no provider and no token sign-in. Throws
 * `IdentityConfigError` for a provider configured in part, an invalid value, an allowlist without a provider, or
 * auto-provisioning without an allowlist.
 */
export function identitySettingsFromEnv(
  env: IdentityEnv,
  options: IdentityConfigOptions = {},
): IdentitySettings | null {
  const providers: ProviderSettings[] = [];
  const warnings: string[] = [];

  const google = clientPair(env, 'LB_GOOGLE_CLIENT_ID', 'LB_GOOGLE_CLIENT_SECRET');
  const hdRaw = get(env, 'LB_GOOGLE_HOSTED_DOMAIN')?.toLowerCase();
  if (google) {
    if (hdRaw !== undefined && !DOMAIN_RE.test(hdRaw)) {
      throw new IdentityConfigError(
        'LB_GOOGLE_HOSTED_DOMAIN',
        'LB_GOOGLE_HOSTED_DOMAIN is not a domain name.',
      );
    }
    providers.push({ kind: 'google', ...google, ...(hdRaw === undefined ? {} : { hostedDomain: hdRaw }) });
  } else if (hdRaw !== undefined) {
    throw new IdentityConfigError(
      'LB_GOOGLE_CLIENT_ID',
      'LB_GOOGLE_HOSTED_DOMAIN is set but LB_GOOGLE_CLIENT_ID is not.',
    );
  }

  const github = clientPair(env, 'LB_GITHUB_CLIENT_ID', 'LB_GITHUB_CLIENT_SECRET');
  if (github) providers.push({ kind: 'github', ...github });

  const oidc = clientPair(env, 'LB_OIDC_CLIENT_ID', 'LB_OIDC_CLIENT_SECRET');
  const issuerRaw = get(env, 'LB_OIDC_ISSUER');
  if (oidc || issuerRaw !== undefined) {
    if (!oidc) {
      throw new IdentityConfigError(
        'LB_OIDC_CLIENT_ID',
        'LB_OIDC_ISSUER is set but LB_OIDC_CLIENT_ID is not.',
      );
    }
    if (issuerRaw === undefined) {
      throw new IdentityConfigError('LB_OIDC_ISSUER', 'LB_OIDC_CLIENT_ID is set but LB_OIDC_ISSUER is not.');
    }
    const issuerUrl = checkEndpoint(issuerRaw, options.allowLoopbackIdp === true);
    if (issuerUrl === null || issuerUrl.search !== '') {
      throw new IdentityConfigError('LB_OIDC_ISSUER', 'LB_OIDC_ISSUER must be the https issuer URL.');
    }
    const label = (get(env, 'LB_OIDC_LABEL') ?? 'Single sign-on').slice(0, 60);
    // The configured string is the issuer identifier, compared exactly with discovery and tokens.
    providers.push({ kind: 'oidc', label, issuer: issuerRaw, ...oidc });
  } else if (get(env, 'LB_OIDC_LABEL') !== undefined) {
    throw new IdentityConfigError('LB_OIDC_ISSUER', 'LB_OIDC_LABEL is set but LB_OIDC_ISSUER is not.');
  }

  const team = get(env, 'LB_CF_ACCESS_TEAM');
  const aud = get(env, 'LB_CF_ACCESS_AUD');
  if (team !== undefined || aud !== undefined) {
    if (team === undefined || normalizeAccessTeam(team) === null) {
      throw new IdentityConfigError(
        'LB_CF_ACCESS_TEAM',
        'LB_CF_ACCESS_TEAM must be your Zero Trust team name (lower-case letters, digits and dashes) when LB_CF_ACCESS_AUD is set.',
      );
    }
    if (aud === undefined || !isAccessAudience(aud)) {
      throw new IdentityConfigError(
        'LB_CF_ACCESS_AUD',
        "LB_CF_ACCESS_AUD must be the Access application's Application Audience (AUD) tag.",
      );
    }
    providers.push({ kind: 'cf-access', team: normalizeAccessTeam(team) as string, audience: aud });
  }

  const tokenRaw = (get(env, 'LB_PANEL_TOKEN_SIGNIN') ?? 'off').toLowerCase();
  if (tokenRaw !== 'on' && tokenRaw !== 'off') {
    throw new IdentityConfigError('LB_PANEL_TOKEN_SIGNIN', 'LB_PANEL_TOKEN_SIGNIN must be on or off.');
  }
  const tokenSignIn = tokenRaw === 'on';

  const emails = list(env, 'LB_LOGIN_ALLOW_EMAILS');
  for (const e of emails) {
    if (!EMAIL_RE.test(e))
      throw new IdentityConfigError('LB_LOGIN_ALLOW_EMAILS', 'LB_LOGIN_ALLOW_EMAILS has an invalid address.');
  }
  const domains = list(env, 'LB_LOGIN_ALLOW_DOMAINS').map((d) => d.replace(/^@/, ''));
  for (const d of domains) {
    if (!DOMAIN_RE.test(d)) {
      throw new IdentityConfigError(
        'LB_LOGIN_ALLOW_DOMAINS',
        'LB_LOGIN_ALLOW_DOMAINS has an invalid domain.',
      );
    }
  }
  const autoRaw = (get(env, 'LB_LOGIN_AUTO_PROVISION') ?? 'off').toLowerCase();
  if (autoRaw !== 'off' && autoRaw !== 'member') {
    throw new IdentityConfigError(
      'LB_LOGIN_AUTO_PROVISION',
      'LB_LOGIN_AUTO_PROVISION must be off or member.',
    );
  }
  const autoProvision = autoRaw as AutoProvision;
  const hasAllow = emails.length + domains.length > 0;

  // Session timeouts are read (and checked) even when the panel is off, so a typo fails at startup either way.
  const idleMinutes = wholeNumber(env, 'LB_SESSION_IDLE_MINUTES', DEFAULT_SESSION_IDLE_MS / 60_000, 5, 1440);
  const maxHours = wholeNumber(env, 'LB_SESSION_MAX_HOURS', DEFAULT_SESSION_ABSOLUTE_MS / 3_600_000, 1, 168);
  let sessionTimeouts: SessionTimeouts;
  try {
    sessionTimeouts = checkSessionTimeouts({
      idleMs: idleMinutes * 60_000,
      absoluteMs: maxHours * 3_600_000,
    });
  } catch {
    throw new IdentityConfigError(
      'LB_SESSION_IDLE_MINUTES',
      'LB_SESSION_IDLE_MINUTES must not be longer than LB_SESSION_MAX_HOURS.',
    );
  }

  const publicRaw = get(env, 'LB_PUBLIC_URL');
  if (providers.length === 0 && !tokenSignIn) {
    const stray = ['LB_LOGIN_ALLOW_EMAILS', 'LB_LOGIN_ALLOW_DOMAINS']
      .concat(autoProvision === 'off' ? [] : ['LB_LOGIN_AUTO_PROVISION'])
      .filter((n) => get(env, n) !== undefined);
    if (stray.length > 0) {
      throw new IdentityConfigError(
        stray[0] as string,
        `${stray[0]} is set but no identity provider is configured.`,
      );
    }
    return null;
  }
  if (autoProvision !== 'off' && !hasAllow) {
    throw new IdentityConfigError(
      'LB_LOGIN_AUTO_PROVISION',
      'LB_LOGIN_AUTO_PROVISION=member needs LB_LOGIN_ALLOW_EMAILS or LB_LOGIN_ALLOW_DOMAINS: without an allowlist anyone with an account at the provider would become a member.',
    );
  }
  const publicUrl = publicRaw === undefined ? null : parsePublicUrl(publicRaw);
  if (publicUrl === null) {
    throw new IdentityConfigError(
      'LB_PUBLIC_URL',
      'Sign-in needs LB_PUBLIC_URL: the origin browsers use, such as https://bridge.example.com (http only for localhost).',
    );
  }
  if (autoProvision === 'off' && hasAllow) {
    warnings.push(
      'An LB_LOGIN_ALLOW_* allowlist is set but LB_LOGIN_AUTO_PROVISION=off: only users who already exist can sign in; unknown people are refused.',
    );
  }
  if (tokenSignIn) {
    warnings.push(
      'LB_PANEL_TOKEN_SIGNIN=on: an admin device token can sign in to the panel. Leave it off once an identity provider works.',
    );
  }
  return Object.freeze({
    publicUrl,
    providers: Object.freeze(providers),
    policy: Object.freeze({
      emails: Object.freeze(emails),
      domains: Object.freeze(domains),
      autoProvision,
    }),
    tokenSignIn,
    sessionTimeouts,
    warnings: Object.freeze(warnings),
  });
}

/**
 * The id a provider is reached by: the `/auth/login/<id>` path segment and the stored `provider` of its identities.
 * Every provider is its kind (there is at most one generic OIDC provider).
 */
export function providerRouteId(p: ProviderSettings): string {
  return p.kind;
}

/**
 * The hosts (with port) identity traffic may reach for these settings: the third outbound allow-list (hard rule 7,
 * ADR-0017). Fixed by the providers, never taken from a request or a response.
 */
export function identityHosts(settings: Pick<IdentitySettings, 'providers'>): string[] {
  const hosts = new Set<string>();
  for (const p of settings.providers) {
    switch (p.kind) {
      case 'google':
        for (const h of GOOGLE_HOSTS) hosts.add(h);
        break;
      case 'github':
        hosts.add('github.com');
        hosts.add('api.github.com');
        break;
      case 'cf-access':
        hosts.add(`${p.team}.cloudflareaccess.com`);
        break;
      case 'oidc':
        hosts.add(new URL(p.issuer).host);
        break;
    }
  }
  return [...hosts];
}

/** Build the providers of `settings`. `fetch` is the allow-listed identity fetch (tests inject a fake provider). */
export function createIdentityProviders(
  settings: Pick<IdentitySettings, 'providers'>,
  deps: { readonly fetch?: FetchLike; readonly clock?: Clock } = {},
): IdentityProvider[] {
  const common = {
    ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }),
    ...(deps.clock === undefined ? {} : { clock: deps.clock }),
  };
  return settings.providers.map((p): IdentityProvider => {
    switch (p.kind) {
      case 'google':
        return createGoogleProvider({
          clientId: p.clientId,
          clientSecret: p.clientSecret,
          ...(p.hostedDomain === undefined ? {} : { hostedDomain: p.hostedDomain }),
          ...common,
        });
      case 'github':
        return createGitHubProvider({
          clientId: p.clientId,
          clientSecret: p.clientSecret,
          ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }),
        });
      case 'oidc':
        return createOidcProvider({
          id: 'oidc',
          label: p.label,
          issuer: p.issuer,
          clientId: p.clientId,
          clientSecret: p.clientSecret,
          endpointHosts: [new URL(p.issuer).host],
          ...common,
        });
      default:
        return createCloudflareAccessProvider({ team: p.team, audience: p.audience, ...common });
    }
  });
}
