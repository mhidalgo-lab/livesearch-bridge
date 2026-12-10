// SPDX-License-Identifier: Apache-2.0
// The fixed allowlist of upstream hosts (ADR-0006, THREAT_MODEL T4). An endpoint is chosen from configuration
// (environment type and API), never from a request, and never followed through a redirect.

export type EnvironmentType = 'production' | 'sandbox';
/**
 * `catalog-service`: the Catalog Service GraphQL endpoint, which serves `productSearch` with `productView` as well as
 * `attributeMetadata`, `refineProduct` and `variants`. `search`: the Live Search storefront endpoint (`productSearch`
 * only, without `productView`). See docs/RESEARCH.md §1.
 */
export type ApiKind = 'catalog-service' | 'search';

export const ENVIRONMENT_TYPES: readonly EnvironmentType[] = Object.freeze(['production', 'sandbox']);
export const API_KINDS: readonly ApiKind[] = Object.freeze(['catalog-service', 'search']);

const ENDPOINTS: Readonly<Record<ApiKind, Readonly<Record<EnvironmentType, string>>>> = Object.freeze({
  'catalog-service': Object.freeze({
    production: 'https://catalog-service.adobe.io/graphql',
    sandbox: 'https://catalog-service-sandbox.adobe.io/graphql',
  }),
  search: Object.freeze({
    production: 'https://commerce.adobe.io/search/graphql',
    sandbox: 'https://commerce-beta.adobe.io/search/graphql',
  }),
});

export function endpointFor(api: ApiKind, environment: EnvironmentType): string {
  const url = ENDPOINTS[api]?.[environment];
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
  return API_KINDS.flatMap((api) => ENVIRONMENT_TYPES.map((env) => endpointFor(api, env)));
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
