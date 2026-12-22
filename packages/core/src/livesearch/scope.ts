// SPDX-License-Identifier: Apache-2.0
// A scope is "which storefront view of the catalog": the data space (environment id), the website, store and store
// view codes, the customer group, and the endpoint. Results in Live Search depend on every one of them, so they are
// configured explicitly and shown back by `whoami` (ADR-0011).
import { type AdminCredential, adminProblems } from '../admin/credential.ts';
import { ErrorCode, LbError } from '../errors.ts';
import type { Secret } from '../secret.ts';
import { adminUrlProblems } from './admin-links.ts';
import {
  ENVIRONMENT_TYPES,
  type EnvironmentType,
  type FixedApiKind,
  isTenantId,
  OPTIMIZER_REGIONS,
} from './endpoints.ts';
import { type Storefront, storefrontProblems } from './storefront.ts';

/** Fields every scope has, whatever its API kind. */
interface ScopeBase {
  /** Configured name ("default" in env mode). Our own label, safe to show. */
  readonly name: string;
  readonly environment: EnvironmentType;
  /** The scope's public storefront, for deep links (P2-09). Absent: no links. */
  readonly storefront?: Storefront;
  /** Stable id for limiter scoping (never the key). */
  readonly credentialId: string;
}

/**
 * A scope on Commerce Optimizer (ADR-0013): a public catalog view. No customer group, no key (public views need
 * none; private views need a signed token, which is not supported). Everything here is to-verify (RESEARCH.md).
 */
export interface OptimizerScope extends ScopeBase {
  readonly api: 'optimizer';
  readonly region: string;
  /** The tenant (instance) id: part of the URL path. */
  readonly tenantId: string;
  /** `AC-View-ID`. */
  readonly viewId: string;
  /** `AC-Price-Book-ID`; absent: the service default. */
  readonly priceBookId?: string;
  /** Policy name to value; sent as `AC-Policy-{name}` headers. Names come from configuration only. */
  readonly policies?: Readonly<Record<string, string>>;
}

export interface CommerceScope extends ScopeBase {
  readonly api: FixedApiKind;
  /** The data space id (`Magento-Environment-Id`). */
  readonly environmentId: string;
  readonly websiteCode: string;
  /** The store (group) code, not the store view code. */
  readonly storeCode: string;
  readonly storeViewCode: string;
  /** A numeric customer group id (hashed on the wire) or an already hashed 40-character hex value. */
  readonly customerGroup: string;
  /**
   * Operator-chosen display names for customer groups, keyed by numeric id or sha1 hash. Our own configuration (not
   * upstream text), validated by `groupNameProblems`.
   */
  readonly customerGroupNames?: Readonly<Record<string, string>>;
  /** The public storefront API key (`X-Api-Key`). Treated as a secret all the same: never logged, never echoed. */
  readonly apiKey?: Secret;
  /**
   * The admin credential (ADR-0020): the project's Services Connector key pair, for the admin read tools. Separate from
   * `apiKey`: the storefront client never reads it and the admin client never reads `apiKey`. Never on an optimizer
   * scope.
   */
  readonly admin?: AdminCredential;
  /**
   * The Commerce admin base URL (https, no credentials, query or fragment) the admin tools build deep links from
   * (P7-09). Our configuration, never upstream text; never fetched. Absent: no admin links.
   */
  readonly adminUrl?: string;
}

/** A commerce scope that has an admin credential. */
export type AdminScope = CommerceScope & { readonly admin: AdminCredential };

export type StoreScope = CommerceScope | OptimizerScope;
/** A scope before its `credentialId` is assigned (configuration validation). */
export type RawScope = Omit<CommerceScope, 'credentialId'> | Omit<OptimizerScope, 'credentialId'>;

export function isOptimizerScope(scope: StoreScope): scope is OptimizerScope {
  return scope.api === 'optimizer';
}

/**
 * The scope as a Catalog Service or Live Search one, or LB_INPUT_INVALID "not available for this API kind" for a
 * Commerce Optimizer scope. Tools that need a customer group, the category tree or a Catalog Service-only query call
 * it, so an unsupported tool says so instead of returning nothing.
 */
export function requireCommerceScope(scope: StoreScope, what: string): CommerceScope {
  if (scope.api !== 'optimizer') return scope;
  throw new LbError(ErrorCode.InputInvalid, `${what} is not available for this API kind (optimizer).`, {
    hint: `Scope "${scope.name}" targets a Commerce Optimizer catalog view. Use a catalog-service or search scope for this, or run search_products, get_facets, get_product, get_product_variants or list_search_attributes on this one.`,
  });
}

/**
 * The scope with its admin credential, or LB_INPUT_INVALID saying how to configure one. Admin tools call it first, so
 * a scope without a credential fails by name instead of sending an unsigned request.
 */
export function requireAdminScope(scope: StoreScope, what: string): AdminScope {
  if (scope.api === 'optimizer') {
    throw new LbError(ErrorCode.InputInvalid, `${what} is not available for this API kind (optimizer).`, {
      hint: `Scope "${scope.name}" targets a Commerce Optimizer catalog view, which has no admin API. Use a catalog-service or search scope that has an admin credential.`,
    });
  }
  if (scope.admin === undefined) {
    throw new LbError(
      ErrorCode.InputInvalid,
      `${what} needs an admin credential, and scope "${scope.name}" has none.`,
      {
        hint: `Configure one for this scope: LB_ADMIN_API_KEY, LB_ADMIN_PRIVATE_KEY_FILE and LB_ADMIN_GATEWAY (or admin: { apiKey, privateKeyFile, gateway } in the configuration file; on the team server, an owner attaches an admin key pair to the scope). Run whoami to see which scopes have one.`,
      },
    );
  }
  return scope as AdminScope;
}

/** The scope, checked for writes (ADR-0021): an admin credential, and writes allowed on this very scope. */
export function requireWriteScope(scope: StoreScope, what: string): AdminScope {
  const admin = requireAdminScope(scope, what);
  if (admin.admin.writes === true) return admin;
  throw new LbError(ErrorCode.WriteRefused, `Writes are not allowed on scope "${scope.name}".`, {
    hint: 'Writes are allowed per scope: LB_ADMIN_WRITES=on, or admin: { writes: true } in the configuration file; on the team server an owner allows them on the scope.',
  });
}

/**
 * Where a write lands: gateway, data space and store view. Two scopes with the same key write to the same lists, so
 * the pipeline locks and checks by this, not by the scope's name. Our own configuration, no key in it.
 */
export function writeKey(scope: AdminScope): string {
  return [
    scope.admin.gateway,
    scope.environmentId,
    scope.websiteCode,
    scope.storeCode,
    scope.storeViewCode,
  ].join('|');
}

/** The id the admin credential's limiter and token cache use: distinct from the storefront credential's. */
export function adminCredentialId(scope: AdminScope): string {
  return scope.admin.id ?? `${scope.credentialId}:admin`;
}

export const NOT_LOGGED_IN_GROUP = '0';

/** Storefront defaults of a fresh commerce install (configuration on stdio, pass-through headers on the server). */
export const SCOPE_DEFAULTS: Readonly<{
  environment: EnvironmentType;
  api: FixedApiKind;
  websiteCode: string;
  storeCode: string;
  storeViewCode: string;
  customerGroup: string;
}> = Object.freeze({
  environment: 'production' as EnvironmentType,
  api: 'catalog-service' as FixedApiKind,
  websiteCode: 'base',
  storeCode: 'main_website_store',
  storeViewCode: 'default',
  customerGroup: NOT_LOGGED_IN_GROUP,
});

/** What a storefront API key looks like: visible ASCII, no spaces. Anything else would only fail later, in a header. */
const API_KEY_RE = /^[\x21-\x7e]{8,512}$/;

export function isApiKey(value: string): boolean {
  return API_KEY_RE.test(value);
}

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

const VIEW_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const POLICY_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,47}$/;
/** ASCII only (a header value), no control characters, no leading or trailing space. */
const POLICY_VALUE_RE =
  /^[A-Za-z0-9_.,:;/&()'+=-](?:[A-Za-z0-9 _.,:;/&()'+=-]{0,126}[A-Za-z0-9_.,:;/&()'+=-])?$/;
export const MAX_POLICIES = 10;

export function isViewId(value: string): boolean {
  return VIEW_ID_RE.test(value);
}

/** Problems with Commerce Optimizer policies (names become header names, so they are held to a strict pattern). */
export function policyProblems(policies: Readonly<Record<string, string>> | undefined): string[] {
  if (policies === undefined) return [];
  const problems: string[] = [];
  const entries = Object.entries(policies);
  if (entries.length > MAX_POLICIES) problems.push(`at most ${MAX_POLICIES} policies may be configured`);
  const seen = new Set<string>();
  for (const [name, value] of entries.slice(0, MAX_POLICIES)) {
    if (!POLICY_NAME_RE.test(name))
      problems.push('a policy name must be 1-48 letters, digits or hyphens, starting with a letter or digit');
    if (seen.has(name.toLowerCase())) problems.push('a policy is named twice (names are not case sensitive)');
    seen.add(name.toLowerCase());
    if (!POLICY_VALUE_RE.test(value))
      problems.push(
        "a policy value must be 1-128 ASCII characters: letters, digits, spaces and . , : ; _ - / & ( ) ' + =",
      );
  }
  return [...new Set(problems)];
}

/** Parses `Brand=Acme,Line=Outdoor` (LB_OPTIMIZER_POLICIES). Throws an Error with our message on bad input. */
export function parsePolicies(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of text.split(',')) {
    if (part.trim() === '') continue;
    const at = part.indexOf('=');
    if (at < 0) throw new Error('each policy must look like Brand=Acme');
    const key = part.slice(0, at).trim();
    if (Object.hasOwn(out, key)) throw new Error(`policy ${key.slice(0, 12)} is given twice`);
    out[key] = part.slice(at + 1).trim();
  }
  const problems = policyProblems(out);
  if (problems.length > 0) throw new Error(problems.join('; '));
  return out;
}

/** Problems with a scope's fields, in our words (configuration validation and `doctor`). */
export function scopeProblems(scope: RawScope): string[] {
  const problems: string[] = [];
  if (!isScopeName(scope.name))
    problems.push(`scope name "${scope.name}" must be lowercase letters, digits, - or _`);
  if (scope.api === 'optimizer') {
    if (!ENVIRONMENT_TYPES.includes(scope.environment))
      problems.push(`environment must be one of ${ENVIRONMENT_TYPES.join(', ')}`);
    if (!OPTIMIZER_REGIONS.includes(scope.region))
      problems.push(`region must be one of ${OPTIMIZER_REGIONS.join(', ')}`);
    if (!isTenantId(scope.tenantId))
      problems.push(
        'tenant id must be 1-64 letters, digits or hyphens, not starting or ending with a hyphen',
      );
    if (!VIEW_ID_RE.test(scope.viewId))
      problems.push('catalog view id must be 1-128 letters, digits, - _ or .');
    if (scope.priceBookId !== undefined && !VIEW_ID_RE.test(scope.priceBookId))
      problems.push('price book id must be 1-128 letters, digits, - _ or .');
    problems.push(...policyProblems(scope.policies));
    if (scope.storefront !== undefined) problems.push(...storefrontProblems(scope.storefront));
    if ((scope as { admin?: unknown }).admin !== undefined)
      problems.push('a Commerce Optimizer scope cannot have an admin credential');
    if ((scope as { adminUrl?: unknown }).adminUrl !== undefined)
      problems.push('a Commerce Optimizer scope cannot have an admin URL');
    return problems;
  }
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
  problems.push(...groupNameProblems(scope.customerGroupNames));
  if (scope.storefront !== undefined) problems.push(...storefrontProblems(scope.storefront));
  if (scope.admin !== undefined) problems.push(...adminProblems(scope.admin));
  // Two credentials, two keys (ADR-0020): the admin API key must not be the storefront key. Compared, never shown.
  if (
    scope.admin !== undefined &&
    scope.apiKey !== undefined &&
    scope.admin.apiKey.reveal() === scope.apiKey.reveal()
  )
    problems.push(
      'the admin API key is the same as the storefront API key; they are separate credentials (use the Services Connector key pair for admin)',
    );
  if (scope.adminUrl !== undefined) problems.push(...adminUrlProblems(scope.adminUrl));
  return problems;
}

export const MAX_GROUP_NAMES = 50;
/** Letters, digits, spaces and a few separators: short and printable, nothing that reads as markup or a control. */
const GROUP_NAME_RE = /^[\p{L}\p{N}][\p{L}\p{N} _.&()'/+-]{0,39}$/u;

/** Problems with configured customer group names, in our words. */
export function groupNameProblems(names: Readonly<Record<string, string>> | undefined): string[] {
  if (names === undefined) return [];
  const problems: string[] = [];
  const entries = Object.entries(names);
  if (entries.length > MAX_GROUP_NAMES)
    problems.push(`at most ${MAX_GROUP_NAMES} customer group names may be configured`);
  for (const [key, name] of entries.slice(0, MAX_GROUP_NAMES)) {
    if (!isCustomerGroup(key))
      problems.push('a customer group name needs a numeric group id or a sha1 hash as its key');
    if (!GROUP_NAME_RE.test(name))
      problems.push(
        "a customer group name must be 1-40 characters: letters, digits, spaces and . _ - & ( ) ' / +, starting with a letter or digit",
      );
  }
  return [...new Set(problems)];
}

/** Parses `0=Guest,2=Wholesale` (LB_CUSTOMER_GROUP_NAMES). Throws an Error with our message on bad input. */
export function parseGroupNames(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of text.split(',')) {
    if (part.trim() === '') continue;
    const at = part.indexOf('=');
    if (at < 0) throw new Error('each entry must look like 2=Wholesale');
    const key = part.slice(0, at).trim();
    if (Object.hasOwn(out, key)) throw new Error(`group ${key.slice(0, 12)} is named twice`);
    out[key] = part.slice(at + 1).trim();
  }
  const problems = groupNameProblems(out);
  if (problems.length > 0) throw new Error(problems.join('; '));
  return out;
}

/** The configured name of a group, if any (matched by id or by hash). */
export async function groupName(
  scope: Pick<CommerceScope, 'customerGroupNames'>,
  group: string,
): Promise<string | undefined> {
  const names = scope.customerGroupNames ?? {};
  if (Object.hasOwn(names, group)) return names[group];
  if (Object.keys(names).length === 0) return undefined;
  const wanted = await customerGroupHash(group);
  for (const [key, value] of Object.entries(names)) {
    if ((await customerGroupHash(key)) === wanted) return value;
  }
  return undefined;
}

/**
 * How a customer group reads in output: "Wholesale (group 2)" when named, "group 2" otherwise; a bare hash is
 * shortened and marked ("hash 1a2b3c4…") so a hash never stands alone. A name configured by id also matches the
 * id's hash, and the other way round.
 */
export async function groupLabel(
  scope: Pick<CommerceScope, 'customerGroupNames'>,
  group: string,
): Promise<string> {
  const name = await groupName(scope, group);
  const shown = GROUP_HASH_RE.test(group) ? `hash ${group.slice(0, 7)}…` : `group ${group}`;
  return name === undefined ? shown : `${name} (${shown})`;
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
  if (group === undefined) return scope;
  if (scope.api === 'optimizer') {
    throw new LbError(
      ErrorCode.InputInvalid,
      'customer_group is not available for this API kind (optimizer): a catalog view, price book and policies take its place.',
      { hint: `Leave out customer_group, or configure policies and a price book on scope "${scope.name}".` },
    );
  }
  if (group === scope.customerGroup) return scope;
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
  if (scope.api === 'optimizer') {
    const policies = Object.entries(scope.policies ?? {})
      .map(([k, v]) => [k.toLowerCase(), v] as const)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return [
      scope.environment,
      scope.api,
      scope.region,
      scope.tenantId,
      scope.viewId,
      scope.priceBookId ?? '',
      JSON.stringify(policies),
    ].join('|');
  }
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
  if (scope.api === 'optimizer') {
    return {
      scope: scope.name,
      environment: scope.environment,
      api: scope.api,
      region: scope.region,
      tenantId: scope.tenantId,
      viewId: scope.viewId,
      priceBookId: scope.priceBookId ?? 'default',
      policies:
        Object.keys(scope.policies ?? {}).length === 0
          ? 'none'
          : Object.keys(scope.policies ?? {}).join(', '),
      apiKey: 'not used',
    };
  }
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
    admin:
      scope.admin === undefined
        ? 'not set'
        : // Presence and gateway only, never a key or a hint: this object is in every tool's structured content.
          `set (${scope.admin.gateway} gateway${scope.admin.writes === true ? ', writes allowed' : ''})`,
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

  /** True when at least one scope has an admin credential: only then are admin tools offered (ADR-0020). */
  hasAdmin(): boolean {
    return [...this.#scopes.values()].some((s) => s.api !== 'optimizer' && s.admin !== undefined);
  }

  /** True when at least one scope allows writes (ADR-0021). */
  hasWrites(): boolean {
    return [...this.#scopes.values()].some((s) => s.api !== 'optimizer' && s.admin?.writes === true);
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
