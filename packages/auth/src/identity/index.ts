// SPDX-License-Identifier: Apache-2.0
export {
  CF_ACCESS_HEADER,
  type CloudflareAccessOptions,
  createCloudflareAccessProvider,
  isAccessAudience,
  normalizeAccessTeam,
} from './cf-access.ts';
export {
  createIdentityProviders,
  IDENTITY_SECRET_NAMES,
  IDENTITY_SETTING_NAMES,
  type IdentityConfigOptions,
  type IdentityEnv,
  type IdentitySettings,
  identityHosts,
  identitySettingsFromEnv,
  type OAuthSettings,
  type ProviderSettings,
  parsePublicUrl,
  providerRouteId,
} from './config.ts';
export {
  IdentityConfigError,
  IdentityError,
  type IdentityErrorCode,
  isIdentityError,
} from './errors.ts';
export {
  createGitHubProvider,
  GITHUB_API_URL,
  GITHUB_AUTHORIZE_URL,
  GITHUB_TOKEN_URL,
  type GitHubProviderOptions,
} from './github.ts';
export {
  createGoogleProvider,
  GOOGLE_ALT_ISSUER,
  GOOGLE_HOSTS,
  GOOGLE_ISSUER,
  type GoogleProviderOptions,
} from './google.ts';
export {
  allowListedFetch,
  checkEndpoint,
  IDP_MAX_RESPONSE_BYTES,
  IDP_TIMEOUT_MS,
  idpJson,
} from './http.ts';
export { ASYMMETRIC_ALGORITHMS, CLOCK_SKEW_SECONDS, JWKS_CACHE_MS, JWKS_COOLDOWN_MS } from './jwt.ts';
export {
  type FinishedLogin,
  finishLogin,
  LOGIN_TTL_MS,
  pkceChallenge,
  type StartedLogin,
  type StartLoginInput,
  safeNext,
  sha256Hex,
  startLogin,
} from './login.ts';
export {
  createOidcProvider,
  DISCOVERY_CACHE_MS,
  ID_TOKEN_MAX_AGE_SECONDS,
  type OidcMetadata,
  type OidcProviderOptions,
  parseDiscovery,
} from './oidc.ts';
export {
  type AllowlistMatch,
  type AutoProvision,
  decideLogin,
  EMPTY_LOGIN_POLICY,
  hasAllowlist,
  type LoginDecision,
  type LoginDenyReason,
  type LoginLookups,
  type LoginPolicy,
  matchAllowlist,
} from './policy.ts';
export {
  type CookieNames,
  checkSessionTimeouts,
  cookieNames,
  DEFAULT_SESSION_ABSOLUTE_MS,
  DEFAULT_SESSION_IDLE_MS,
  DEFAULT_SESSION_TIMEOUTS,
  hashSecret,
  isRecentAuth,
  loadSession,
  MAX_SESSIONS_PER_USER,
  type NewSession,
  newSecret,
  newSession,
  RECENT_AUTH_WINDOW_MS,
  SESSION_TOUCH_INTERVAL_MS,
  type SessionCheck,
  type SessionFailure,
  type SessionTimeouts,
} from './session.ts';
export {
  cleanSetupCode,
  hashSetupCode,
  type IssuedSetupCode,
  type IssueSetupCodeInput,
  issueSetupCode,
  looksLikeSetupCode,
  SETUP_CODE_DEFAULT_MINUTES,
  SETUP_CODE_MAX_MINUTES,
  SETUP_CODE_MIN_MINUTES,
} from './setup.ts';
export {
  type AuthorizationRequest,
  type AuthorizationResult,
  type CompleteHooks,
  canonicalEmail,
  type HeaderIdentityProvider,
  type IdentityProvider,
  PROVIDER_ID_RE,
  type RedirectIdentityProvider,
  type VerifiedIdentity,
} from './types.ts';
