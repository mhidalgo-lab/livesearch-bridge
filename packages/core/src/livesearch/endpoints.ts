// SPDX-License-Identifier: Apache-2.0
// The fixed allowlist of upstream hosts (ADR-0006, THREAT_MODEL T4). An endpoint is chosen from configuration
// (environment type and API), never from a request, and never followed through a redirect.

export type EnvironmentType = 'production' | 'sandbox';
/**
 * `catalog-service`: the Catalog Service GraphQL endpoint, which serves `productSearch` with `productView` as well as
 * `attributeMetadata`, `refineProduct` and `variants`. `search`: the Live Search storefront endpoint (`productSearch`
 * only, without `productView`). See docs/RESEARCH.md §1.
 */
export type FixedApiKind = 'catalog-service' | 'search';
/**
 * `optimizer`: Adobe Commerce Optimizer, public catalog views only (ADR-0013). Its host is built from a closed list of
 * regions and a validated tenant id (see `optimizerEndpoint`), not taken from the fixed table.
 */
export type ApiKind = FixedApiKind | 'optimizer';

export const ENVIRONMENT_TYPES: readonly EnvironmentType[] = Object.freeze(['production', 'sandbox']);
export const FIXED_API_KINDS: readonly FixedApiKind[] = Object.freeze(['catalog-service', 'search']);
export const API_KINDS: readonly ApiKind[] = Object.freeze(['catalog-service', 'search', 'optimizer']);

/** The closed list of Commerce Optimizer regions (docs/RESEARCH.md; to-verify, grow it only with an ADR note). */
export const OPTIMIZER_REGIONS: readonly string[] = Object.freeze(['na1']);
/** A tenant id goes into the URL path, so it is held to letters, digits and hyphens. */
const TENANT_ID_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,62}[A-Za-z0-9])?$/;

export function isTenantId(value: string): boolean {
  return TENANT_ID_RE.test(value);
}

const ENDPOINTS: Readonly<Record<FixedApiKind, Readonly<Record<EnvironmentType, string>>>> = Object.freeze({
  'catalog-service': Object.freeze({
    production: 'https://catalog-service.adobe.io/graphql',
    sandbox: 'https://catalog-service-sandbox.adobe.io/graphql',
  }),
  search: Object.freeze({
    production: 'https://commerce.adobe.io/search/graphql',
    sandbox: 'https://commerce-beta.adobe.io/search/graphql',
  }),
});

/**
 * The Commerce Optimizer Merchandising endpoint: `https://{region}[-sandbox].api.commerce.adobe.com/{tenant}/graphql`
 * (ADR-0013, hard rule 7). Region and environment come from closed lists and the tenant id is validated, so the
 * host never holds anything a caller or the catalog chose.
 */
export function optimizerEndpoint(region: string, environment: EnvironmentType, tenantId: string): string {
  if (
    !OPTIMIZER_REGIONS.includes(region) ||
    !ENVIRONMENT_TYPES.includes(environment) ||
    !isTenantId(tenantId)
  ) {
    throw new Error('No Commerce Optimizer endpoint for this region, environment and tenant id.');
  }
  const host = environment === 'sandbox' ? `${region}-sandbox` : region;
  return `https://${host}.api.commerce.adobe.com/${tenantId}/graphql`;
}

/** The endpoint of one of the two fixed APIs. Commerce Optimizer scopes use `optimizerEndpoint`. */
export function endpointFor(api: ApiKind, environment: EnvironmentType): string {
  const known =
    (FIXED_API_KINDS as readonly string[]).includes(api) && ENVIRONMENT_TYPES.includes(environment);
  const url = known ? ENDPOINTS[api as FixedApiKind][environment] : undefined;
  // Configuration validates both values; this guards callers that skip it, so nothing ever sends to "undefined".
  if (url === undefined) {
    throw new Error(
      `No Live Search endpoint for API "${String(api)}" and environment "${String(environment)}".`,
    );
  }
  return url;
}

/**
 * The Live Search admin API (ADR-0020), one endpoint per gateway. The gateway is the one the Services Connector key
 * pair was registered with (`production` or `sandbox`), not the type of the data space. Fixed here, never chosen by a
 * request.
 */
export type AdminGateway = EnvironmentType;
export const ADMIN_PATH = '/search-admin/graphql';
const ADMIN_ENDPOINTS: Readonly<Record<AdminGateway, string>> = Object.freeze({
  production: 'https://commerce.adobe.io/search-admin/graphql',
  sandbox: 'https://commerce-beta.adobe.io/search-admin/graphql',
});

export function adminEndpointFor(gateway: AdminGateway): string {
  const url = ENVIRONMENT_TYPES.includes(gateway) ? ADMIN_ENDPOINTS[gateway] : undefined;
  if (url === undefined) throw new Error(`No Live Search admin endpoint for gateway "${String(gateway)}".`);
  return url;
}

/**
 * The admin URL under a loopback test override: the override's origin with the admin path, so one `LB_TEST_ENDPOINT`
 * serves both APIs and a fake upstream tells them apart by path. The host checked the override is loopback.
 */
export function adminOverrideEndpoint(override: string): string {
  return new URL(ADMIN_PATH, override).href;
}

/** The two admin URLs. Not part of `allEndpoints()`: the live suite adds them only when an admin credential is set. */
export function allAdminEndpoints(): string[] {
  return ENVIRONMENT_TYPES.map((g) => adminEndpointFor(g));
}

/** Every allowed storefront upstream URL (the live suite's read-only fetch checks against it). */
export function allEndpoints(): string[] {
  return FIXED_API_KINDS.flatMap((api) => ENVIRONMENT_TYPES.map((env) => endpointFor(api, env)));
}

/**
 * A test-only override must be plain HTTP or HTTPS on a loopback address: the fake upstream the smoke test and the
 * local docs start. Anything else is refused, so a misconfigured override can never send the key off the machine.
 */
export function isLoopbackEndpoint(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  if (parsed.username !== '' || parsed.password !== '') return false;
  return ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname);
}
