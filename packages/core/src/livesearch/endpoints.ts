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
  const url = (ENDPOINTS as Partial<Record<string, Record<string, string>>>)[api]?.[environment];
  // Configuration validates both values; this guards callers that skip it, so nothing ever sends to "undefined".
  if (url === undefined) {
    throw new Error(
      `No Live Search endpoint for API "${String(api)}" and environment "${String(environment)}".`,
    );
  }
  return url;
}

/** Every allowed upstream URL (the live suite's read-only fetch checks against it). */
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
