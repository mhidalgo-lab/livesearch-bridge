// SPDX-License-Identifier: Apache-2.0
// Pass-through workspaces (P3-12, ADR-0015): the request brings its own storefront key and scope headers. Validated
// with core's scope rules; the key is wrapped in `Secret` here and never stored, logged or audited.
import {
  type CommerceScope,
  ENVIRONMENT_TYPES,
  FIXED_API_KINDS,
  isApiKey,
  type RawScope,
  SCOPE_DEFAULTS,
  Secret,
  scopeProblems,
} from '@livesearch-bridge/core';

export const PASS_THROUGH_HEADERS: Readonly<
  Record<
    | 'apiKey'
    | 'environmentId'
    | 'environment'
    | 'api'
    | 'websiteCode'
    | 'storeCode'
    | 'storeViewCode'
    | 'customerGroup',
    string
  >
> = Object.freeze({
  apiKey: 'LB-Api-Key',
  environmentId: 'LB-Environment-Id',
  environment: 'LB-Environment',
  api: 'LB-Api',
  websiteCode: 'LB-Website-Code',
  storeCode: 'LB-Store-Code',
  storeViewCode: 'LB-Store-View-Code',
  customerGroup: 'LB-Customer-Group',
});

export type PassThroughResult =
  | {
      readonly ok: true;
      readonly scope: CommerceScope;
      /** First 8 hex characters of the key's fingerprint, for the audit row. */
      readonly fingerprint: string;
    }
  | { readonly ok: false; readonly message: string };

const SCOPE_NAME = 'default';
const PLACEHOLDER_ENV_ID = 'placeholder-env-id';

function header(headers: Headers, name: string): string | undefined {
  const value = headers.get(name)?.trim();
  return value === undefined || value === '' ? undefined : value;
}

const bad = (name: string, rule: string): PassThroughResult => ({
  ok: false,
  message: `Header ${name} is not valid: ${rule}. The value is not shown.`,
});

/**
 * The scope a pass-through request asks for, or our own message naming the offending header (never its value).
 * `LB-Api-Key` and `LB-Environment-Id` are required; the others default as on stdio.
 */
export async function parsePassThrough(headers: Headers): Promise<PassThroughResult> {
  const H = PASS_THROUGH_HEADERS;
  const key = header(headers, H.apiKey);
  if (key === undefined)
    return { ok: false, message: `Header ${H.apiKey} is required for a pass-through workspace.` };
  if (!isApiKey(key)) return bad(H.apiKey, '8 to 512 visible ASCII characters, no spaces');
  const environmentId = header(headers, H.environmentId);
  if (environmentId === undefined) {
    return { ok: false, message: `Header ${H.environmentId} is required for a pass-through workspace.` };
  }

  const environment = header(headers, H.environment) ?? SCOPE_DEFAULTS.environment;
  if (!(ENVIRONMENT_TYPES as readonly string[]).includes(environment)) {
    return bad(H.environment, `one of ${ENVIRONMENT_TYPES.join(', ')}`);
  }
  const api = header(headers, H.api) ?? SCOPE_DEFAULTS.api;
  if (!(FIXED_API_KINDS as readonly string[]).includes(api)) {
    return bad(H.api, `one of ${FIXED_API_KINDS.join(', ')}`);
  }
  const base = {
    name: SCOPE_NAME,
    environment: environment as CommerceScope['environment'],
    api: api as CommerceScope['api'],
    environmentId: PLACEHOLDER_ENV_ID,
    websiteCode: SCOPE_DEFAULTS.websiteCode,
    storeCode: SCOPE_DEFAULTS.storeCode,
    storeViewCode: SCOPE_DEFAULTS.storeViewCode,
    customerGroup: SCOPE_DEFAULTS.customerGroup,
  };
  const fields = [
    ['environmentId', H.environmentId, environmentId],
    ['websiteCode', H.websiteCode, header(headers, H.websiteCode)],
    ['storeCode', H.storeCode, header(headers, H.storeCode)],
    ['storeViewCode', H.storeViewCode, header(headers, H.storeViewCode)],
    ['customerGroup', H.customerGroup, header(headers, H.customerGroup)],
  ] as const;
  const values: Record<string, string> = {};
  for (const [field, name, value] of fields) {
    if (value === undefined) continue;
    // Each value is checked alone against core's rules, so a problem is attributed to its own header.
    const problems = scopeProblems({ ...base, [field]: value } as RawScope);
    if (problems.length > 0) return bad(name, problems[0] ?? 'does not match the expected format');
    values[field] = value;
  }
  const secret = new Secret(key);
  const fingerprint = await secret.fingerprint();
  const scope: CommerceScope = {
    ...base,
    ...values,
    environmentId,
    apiKey: secret,
    credentialId: `pass-through:${fingerprint}`,
  };
  return { ok: true, scope, fingerprint: fingerprint.slice(0, 8) };
}
