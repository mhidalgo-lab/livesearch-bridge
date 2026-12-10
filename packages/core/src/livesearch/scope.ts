// SPDX-License-Identifier: Apache-2.0
// A scope is "which storefront view of the catalog": the data space (environment id), the website, store and store
// view codes, the customer group, and the endpoint. Results in Live Search depend on every one of them, so they are
// configured explicitly and shown back by `whoami` (ADR-0011).
import { ErrorCode, LbError } from '../errors.ts';
import type { Secret } from '../secret.ts';
import type { ApiKind, EnvironmentType } from './endpoints.ts';

export interface StoreScope {
  /** Configured name ("default" in env mode). Our own label, safe to show. */
  readonly name: string;
  /** The data space id (`Magento-Environment-Id`). */
  readonly environmentId: string;
  readonly environment: EnvironmentType;
  readonly api: ApiKind;
  readonly websiteCode: string;
  /** The store (group) code, not the store view code. */
  readonly storeCode: string;
  readonly storeViewCode: string;
  /** A numeric customer group id (hashed on the wire) or an already hashed 40-character hex value. */
  readonly customerGroup: string;
  /** The public storefront API key (`X-Api-Key`). Treated as a secret all the same: never logged, never echoed. */
  readonly apiKey?: Secret;
  /** Stable id for limiter scoping (never the key). */
  readonly credentialId: string;
}

export const NOT_LOGGED_IN_GROUP = '0';

const CODE_RE = /^[A-Za-z0-9_-]{1,64}$/;
const ENV_ID_RE = /^[A-Za-z0-9-]{8,64}$/;
const GROUP_ID_RE = /^\d{1,10}$/;
const GROUP_HASH_RE = /^[0-9a-f]{40}$/;
const SCOPE_NAME_RE = /^[a-z][a-z0-9_-]{0,31}$/;

export function isScopeName(name: string): boolean {
  return SCOPE_NAME_RE.test(name);
}

export function isCustomerGroup(value: string): boolean {
  return GROUP_ID_RE.test(value) || GROUP_HASH_RE.test(value);
}

/** Problems with a scope's fields, in our words (configuration validation and `doctor`). */
export function scopeProblems(scope: Omit<StoreScope, 'credentialId'>): string[] {
  const problems: string[] = [];
  if (!isScopeName(scope.name))
    problems.push(`scope name "${scope.name}" must be lowercase letters, digits, - or _`);
  if (!ENV_ID_RE.test(scope.environmentId))
    problems.push('environment id must be 8-64 letters, digits or dashes');
  for (const [field, value] of [
    ['website code', scope.websiteCode],
    ['store code', scope.storeCode],
    ['store view code', scope.storeViewCode],
  ] as const) {
    if (!CODE_RE.test(value)) problems.push(`${field} must be 1-64 letters, digits, - or _`);
  }
  if (!isCustomerGroup(scope.customerGroup)) {
    problems.push('customer group must be a numeric group id or a 40-character lowercase sha1 hex value');
  }
  return problems;
}

/**
 * The value sent as `Magento-Customer-Group` and `context.customerGroup`: the sha1 of the numeric group id, as the
 * storefront sends it (docs/RESEARCH.md §3). A value that is already a sha1 hex string is sent as it is.
 */
export async function customerGroupHash(group: string): Promise<string> {
  if (GROUP_HASH_RE.test(group)) return group;
  if (!GROUP_ID_RE.test(group)) {
    throw new LbError(
      ErrorCode.InputInvalid,
      'A customer group must be a numeric group id or a sha1 hex value.',
      {
        hint: 'Use the numeric customer group id (0 is NOT LOGGED IN) or its sha1 hash.',
      },
    );
  }
  const digest = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(group));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** A scope with a different customer group (per-call override). */
export function withCustomerGroup(scope: StoreScope, group: string | undefined): StoreScope {
  if (group === undefined || group === scope.customerGroup) return scope;
  if (!isCustomerGroup(group)) {
    throw new LbError(
      ErrorCode.InputInvalid,
      'customer_group must be a numeric group id or a sha1 hex value.',
      {
        hint: 'Use the numeric customer group id (0 is NOT LOGGED IN) or its sha1 hash.',
      },
    );
  }
  return { ...scope, customerGroup: group };
}

/** Everything that changes what Live Search answers for this scope, except the key. Used as a cache key. */
export function scopeFingerprint(scope: StoreScope): string {
  return [
    scope.environment,
    scope.api,
    scope.environmentId,
    scope.websiteCode,
    scope.storeCode,
    scope.storeViewCode,
    scope.customerGroup,
  ].join('|');
}

/** What a scope looks like to an agent: our configuration, never the key. */
export function describeScope(scope: StoreScope): Record<string, string> {
  return {
    scope: scope.name,
    environment: scope.environment,
    api: scope.api,
    environmentId: scope.environmentId,
    websiteCode: scope.websiteCode,
    storeCode: scope.storeCode,
    storeViewCode: scope.storeViewCode,
    customerGroup: scope.customerGroup,
    apiKey: scope.apiKey === undefined ? 'not set' : scope.apiKey.hint(),
  };
}

/** The scopes one caller may use. */
export class ScopeSet {
  readonly #scopes: ReadonlyMap<string, StoreScope>;
  readonly defaultName: string;

  constructor(scopes: readonly StoreScope[], defaultName?: string) {
    if (scopes.length === 0) throw new Error('A ScopeSet needs at least one scope.');
    this.#scopes = new Map(scopes.map((s) => [s.name, s]));
    const first = scopes[0] as StoreScope;
    this.defaultName = defaultName ?? first.name;
    if (!this.#scopes.has(this.defaultName))
      throw new Error(`Default scope "${this.defaultName}" is not defined.`);
  }

  names(): string[] {
    return [...this.#scopes.keys()];
  }

  get(name?: string): StoreScope {
    const key = name ?? this.defaultName;
    const scope = this.#scopes.get(key);
    if (scope === undefined) {
      throw new LbError(ErrorCode.ScopeUnknown, `There is no scope named "${key.slice(0, 32)}".`, {
        hint: `Use one of: ${this.names().join(', ')}. Run whoami to see what each one points at.`,
      });
    }
    return scope;
  }
}
