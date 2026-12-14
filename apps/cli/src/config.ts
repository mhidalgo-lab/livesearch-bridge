// SPDX-License-Identifier: Apache-2.0
// Configuration for stdio mode (docs/guide/configuration.md). Two sources:
//   A. LB_* environment variables: one scope, named "default";
//   B. LB_CONFIG: a YAML file with named scopes; secrets only as ${ENV} references, never inline.
// Every LB_* name is known: an unknown one fails startup with the list of valid names, so a typo never silently
// changes what the server searches as. Secrets never come from command-line flags.
import { readFileSync } from 'node:fs';
import {
  API_KINDS,
  type ApiKind,
  DEFAULT_GROUPS,
  DEFAULT_LIMITS,
  ENVIRONMENT_TYPES,
  type EnvironmentType,
  groupNameProblems,
  HARD_LIMITS,
  isLoopbackEndpoint,
  type Limits,
  NOT_LOGGED_IN_GROUP,
  OPTIMIZER_REGIONS,
  parseGroupNames,
  parsePolicies,
  parseStorefrontUrl,
  patternProblem,
  policyProblems,
  type RawScope,
  Secret,
  type Storefront,
  type StoreScope,
  scopeProblems,
  TOOL_GROUPS,
  type ToolGroup,
} from '@livesearch-bridge/core';
import { parse as parseYaml } from 'yaml';

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

export const ENV_KEYS = [
  'LB_CONFIG',
  'LB_SCOPE',
  'LB_ENVIRONMENT_ID',
  'LB_API_KEY',
  'LB_ENVIRONMENT',
  'LB_API',
  'LB_WEBSITE_CODE',
  'LB_STORE_CODE',
  'LB_STORE_VIEW_CODE',
  'LB_CUSTOMER_GROUP',
  'LB_CUSTOMER_GROUP_NAMES',
  'LB_OPTIMIZER_REGION',
  'LB_OPTIMIZER_TENANT_ID',
  'LB_OPTIMIZER_VIEW_ID',
  'LB_OPTIMIZER_PRICE_BOOK_ID',
  'LB_OPTIMIZER_POLICIES',
  'LB_STOREFRONT_URL',
  'LB_STOREFRONT_PRODUCT_PATH',
  'LB_STOREFRONT_SEARCH_PATH',
  'LB_STOREFRONT_CATEGORY_PATH',
  'LB_TOOLS',
  'LB_GROUPS',
  'LB_CALL_BUDGET',
  'LB_CONCURRENCY',
  'LB_LIMITS_DEFAULT_ROWS',
  'LB_LIMITS_MAX_ROWS',
  'LB_LIMITS_RESPONSE_BYTES',
  'LB_LIMITS_TIMEOUT_MS',
  'LB_LOG_LEVEL',
  'LB_CACHE',
  'LB_TEST_ENDPOINT',
] as const;

/** Names the live test suite reads; ignored here so one environment can hold both. */
/** Names used by the live suite and the repository scripts, never by the server. */
const IGNORED_PREFIXES = ['LB_LIVE_', 'LB_DENYLIST'];

/** Storefront defaults of a fresh commerce install. Every one can be overridden. */
export const SCOPE_DEFAULTS = Object.freeze({
  environment: 'production' as EnvironmentType,
  api: 'catalog-service' as ApiKind,
  websiteCode: 'base',
  storeCode: 'main_website_store',
  storeViewCode: 'default',
  customerGroup: NOT_LOGGED_IN_GROUP,
});

export interface ServerConfig {
  readonly kind: 'ready';
  readonly source: 'env' | 'file';
  readonly scopes: readonly StoreScope[];
  readonly defaultScope: string;
  readonly tools: readonly string[] | undefined;
  readonly groups: readonly ToolGroup[];
  readonly limits: Limits;
  readonly concurrency: number;
  /** Response cache on (default) or off (`LB_CACHE=off`). */
  readonly cache: boolean;
  readonly logLevel: 'debug' | 'info' | 'warn' | 'error';
  readonly endpointOverride: string | undefined;
}

/** No data space configured: the server starts and its only tool explains what to set. */
export interface SetupConfig {
  readonly kind: 'setup';
  /** Names of the settings that are missing, for the setup message (never values). */
  readonly missing: readonly string[];
  readonly logLevel: 'debug' | 'info' | 'warn' | 'error';
}

export type LoadedConfig = ServerConfig | SetupConfig;

type Env = Readonly<Record<string, string | undefined>>;

function list(value: string | undefined): string[] | undefined {
  if (value === undefined || value.trim() === '') return undefined;
  return value
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function int(name: string, value: string | undefined, def: number, max: number, min = 1): number {
  if (value === undefined || value.trim() === '') return def;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max)
    throw new ConfigError(`${name} must be an integer from ${min} to ${max}.`);
  return n;
}

function oneOf<T extends string>(name: string, value: string | undefined, allowed: readonly T[], def: T): T {
  if (value === undefined || value.trim() === '') return def;
  if (!(allowed as readonly string[]).includes(value))
    throw new ConfigError(`${name} must be one of ${allowed.join(', ')}.`);
  return value as T;
}

function checkUnknownEnv(env: Env): void {
  const unknown = Object.keys(env).filter(
    (k) =>
      k.startsWith('LB_') &&
      !(ENV_KEYS as readonly string[]).includes(k) &&
      !IGNORED_PREFIXES.some((p) => k.startsWith(p)),
  );
  if (unknown.length > 0) {
    throw new ConfigError(
      `Unknown setting${unknown.length === 1 ? '' : 's'} ${unknown.join(', ')}. Valid: ${ENV_KEYS.join(', ')}.`,
    );
  }
}

function limitsFrom(env: Env, fileBudget?: number): Limits {
  return {
    ...DEFAULT_LIMITS,
    defaultRows: int(
      'LB_LIMITS_DEFAULT_ROWS',
      env['LB_LIMITS_DEFAULT_ROWS'],
      DEFAULT_LIMITS.defaultRows,
      HARD_LIMITS.defaultRows,
    ),
    maxRows: int(
      'LB_LIMITS_MAX_ROWS',
      env['LB_LIMITS_MAX_ROWS'],
      DEFAULT_LIMITS.maxRows,
      HARD_LIMITS.maxRows,
    ),
    maxResponseBytes: int(
      'LB_LIMITS_RESPONSE_BYTES',
      env['LB_LIMITS_RESPONSE_BYTES'],
      DEFAULT_LIMITS.maxResponseBytes,
      HARD_LIMITS.maxResponseBytes,
      65_536,
    ),
    requestTimeoutMs: int(
      'LB_LIMITS_TIMEOUT_MS',
      env['LB_LIMITS_TIMEOUT_MS'],
      DEFAULT_LIMITS.requestTimeoutMs,
      HARD_LIMITS.requestTimeoutMs,
      1_000,
    ),
    callBudget: int(
      'LB_CALL_BUDGET',
      env['LB_CALL_BUDGET'],
      fileBudget ?? DEFAULT_LIMITS.callBudget,
      HARD_LIMITS.callBudget,
    ),
  };
}

function finishScope(raw: RawScope, where: string): StoreScope {
  const problems = scopeProblems(raw);
  if (problems.length > 0) throw new ConfigError(`${where}: ${problems.join('; ')}.`);
  return { ...raw, credentialId: `scope:${raw.name}` } as StoreScope;
}

/** Settings that only mean something for one API kind (ADR-0013). */
const OPTIMIZER_ENV = [
  'LB_OPTIMIZER_REGION',
  'LB_OPTIMIZER_TENANT_ID',
  'LB_OPTIMIZER_VIEW_ID',
  'LB_OPTIMIZER_PRICE_BOOK_ID',
  'LB_OPTIMIZER_POLICIES',
] as const;
const COMMERCE_ENV = [
  'LB_ENVIRONMENT_ID',
  'LB_API_KEY',
  'LB_WEBSITE_CODE',
  'LB_STORE_CODE',
  'LB_STORE_VIEW_CODE',
  'LB_CUSTOMER_GROUP',
  'LB_CUSTOMER_GROUP_NAMES',
] as const;
const OPTIMIZER_KEYS = ['region', 'tenantId', 'viewId', 'priceBookId', 'policies'] as const;
const COMMERCE_KEYS = [
  'environmentId',
  'apiKey',
  'websiteCode',
  'storeCode',
  'storeViewCode',
  'customerGroup',
  'customerGroupNames',
] as const;
const PRIVATE_VIEW_MESSAGE =
  'Private catalog views (a signed token) are not supported: use a public catalog view, which needs no key';

const isSet = (v: string | undefined): v is string => v !== undefined && v.trim() !== '';

/** `Brand=Acme` (env) or a mapping (YAML) to validated policies. */
function policiesFrom(raw: unknown, where: string): Record<string, string> | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw === 'string') {
    try {
      return parsePolicies(raw);
    } catch (e) {
      throw new ConfigError(`${where}: ${e instanceof Error ? e.message : 'invalid policies'}.`);
    }
  }
  if (typeof raw !== 'object' || Array.isArray(raw))
    throw new ConfigError(`${where} must be a mapping of policy name to value.`);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean')
      throw new ConfigError(`${where}: the value of policy ${k.slice(0, 12)} must be a string.`);
    out[k] = String(v).trim();
  }
  const problems = policyProblems(out);
  if (problems.length > 0) throw new ConfigError(`${where}: ${problems.join('; ')}.`);
  return out;
}

/** `0=Guest,2=Wholesale` (env) or a mapping (YAML) to validated display names. */
function groupNames(raw: unknown, where: string): Record<string, string> | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw === 'string') {
    try {
      return parseGroupNames(raw);
    } catch (e) {
      throw new ConfigError(`${where}: ${e instanceof Error ? e.message : 'invalid customer group names'}.`);
    }
  }
  if (typeof raw !== 'object' || Array.isArray(raw))
    throw new ConfigError(`${where} must be a mapping of customer group id to name.`);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v !== 'string')
      throw new ConfigError(`${where}: the name of group ${k.slice(0, 12)} must be a string.`);
    out[k] = v.trim();
  }
  const problems = groupNameProblems(out);
  if (problems.length > 0) throw new ConfigError(`${where}: ${problems.join('; ')}.`);
  return out;
}

/** The storefront of a scope, from the base URL and optional path patterns. Absent URL: no storefront. */
function storefrontFrom(
  raw: {
    url?: string | undefined;
    product?: string | undefined;
    search?: string | undefined;
    category?: string | undefined;
  },
  where: string,
  urlName: string,
  strict = false,
): Storefront | undefined {
  const given = (v: string | undefined) => v !== undefined && v.trim() !== '';
  if (raw.url === undefined || raw.url.trim() === '') {
    // Patterns without a URL: an error in environment mode; in a file, patterns from `defaults` may sit unused.
    if (strict && (given(raw.product) || given(raw.search) || given(raw.category)))
      throw new ConfigError(`${where}: storefront paths need ${urlName} to be set.`);
    return undefined;
  }
  const parsed = parseStorefrontUrl(raw.url);
  if ('problem' in parsed) throw new ConfigError(`${where}: ${parsed.problem}.`);
  const sf: { url: string; productPath?: string; searchPath?: string; categoryPath?: string } = {
    url: parsed.url,
  };
  for (const [kind, value, key] of [
    ['product', raw.product, 'productPath'],
    ['search', raw.search, 'searchPath'],
    ['category', raw.category, 'categoryPath'],
  ] as const) {
    if (value === undefined || value.trim() === '') continue;
    const problem = patternProblem(kind, value.trim());
    if (problem !== undefined) throw new ConfigError(`${where}: ${problem}.`);
    sf[key] = value.trim();
  }
  return sf;
}

function groupsFrom(env: Env): ToolGroup[] {
  const names = list(env['LB_GROUPS']);
  if (names === undefined) return [...DEFAULT_GROUPS];
  const unknown = names.filter((g) => !(TOOL_GROUPS as readonly string[]).includes(g));
  if (unknown.length > 0)
    throw new ConfigError(
      `Unknown group(s) in LB_GROUPS: ${unknown.join(', ')}. Valid: ${DEFAULT_GROUPS.join(', ')}.`,
    );
  return names as ToolGroup[];
}

function endpointOverrideFrom(env: Env): string | undefined {
  const v = env['LB_TEST_ENDPOINT'];
  if (v === undefined || v === '') return undefined;
  if (!isLoopbackEndpoint(v)) {
    throw new ConfigError(
      'LB_TEST_ENDPOINT is for local testing only and must point at a loopback address (127.0.0.1, localhost or [::1]).',
    );
  }
  return v;
}

// ---- YAML file -----------------------------------------------------------------------------------------------------

const FILE_KEYS = ['defaults', 'scopes', 'defaultScope', 'tools', 'groups', 'callBudget'];
const SCOPE_KEYS = [
  'region',
  'tenantId',
  'viewId',
  'priceBookId',
  'policies',
  'environmentId',
  'apiKey',
  'environment',
  'api',
  'websiteCode',
  'storeCode',
  'storeViewCode',
  'customerGroup',
  'customerGroupNames',
  'storefrontUrl',
  'storefrontProductPath',
  'storefrontSearchPath',
  'storefrontCategoryPath',
];
const ENV_REF_RE = /^\$\{([A-Z][A-Z0-9_]{0,63})\}$/;

function checkKeys(obj: Record<string, unknown>, allowed: readonly string[], where: string): void {
  const unknown = Object.keys(obj).filter((k) => !allowed.includes(k));
  if (unknown.some((k) => /token|jwt|private|signing|secret/i.test(k)))
    throw new ConfigError(`${where}: ${PRIVATE_VIEW_MESSAGE}.`);
  if (unknown.length > 0)
    throw new ConfigError(`${where}: unknown key(s) ${unknown.join(', ')}. Valid: ${allowed.join(', ')}.`);
}

function str(obj: Record<string, unknown>, key: string, where: string): string | undefined {
  const v = obj[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v === 'number' && key === 'customerGroup') return String(v);
  if (typeof v !== 'string') throw new ConfigError(`${where}.${key} must be a string.`);
  return v;
}

/** What a storefront API key looks like: visible ASCII, no spaces. Anything else would only fail later, in a header. */
const API_KEY_RE = /^[\x21-\x7e]{8,512}$/;

/** A key as a `Secret`, or a configuration error that names the setting, never the value. */
function apiKeySecret(value: string, setting: string): Secret {
  if (!API_KEY_RE.test(value))
    throw new ConfigError(
      `${setting} does not look like an API key: 8 to 512 visible ASCII characters, no spaces.`,
    );
  return new Secret(value);
}

/** `${NAME}` resolved from the environment. A literal key in the file is refused: files get copied and committed. */
function secretRef(value: string | undefined, env: Env, where: string): Secret | undefined {
  if (value === undefined) return undefined;
  const m = ENV_REF_RE.exec(value);
  if (!m?.[1]) {
    throw new ConfigError(
      `${where}.apiKey must be an environment reference such as \${LB_API_KEY}, never the key itself.`,
    );
  }
  const resolved = env[m[1]];
  if (resolved === undefined || resolved === '')
    throw new ConfigError(`${where}.apiKey refers to ${m[1]}, which is not set.`);
  return apiKeySecret(resolved.trim(), `${where}.apiKey (${m[1]})`);
}

export function parseConfigFile(
  text: string,
  env: Env,
): { scopes: StoreScope[]; defaultScope: string; tools?: string[]; groups?: string[]; callBudget?: number } {
  let doc: unknown;
  try {
    doc = parseYaml(text, { maxAliasCount: 0 });
  } catch (e) {
    throw new ConfigError(
      `LB_CONFIG is not valid YAML: ${e instanceof Error ? e.message.split('\n')[0] : 'parse error'}.`,
    );
  }
  if (doc === null || typeof doc !== 'object' || Array.isArray(doc))
    throw new ConfigError('LB_CONFIG must be a YAML mapping.');
  const root = doc as Record<string, unknown>;
  checkKeys(root, FILE_KEYS, 'LB_CONFIG');
  const defaults = (root['defaults'] ?? {}) as Record<string, unknown>;
  if (typeof defaults !== 'object' || Array.isArray(defaults))
    throw new ConfigError('defaults must be a mapping.');
  checkKeys(defaults, SCOPE_KEYS, 'defaults');
  const scopesRaw = root['scopes'];
  if (
    scopesRaw === null ||
    typeof scopesRaw !== 'object' ||
    Array.isArray(scopesRaw) ||
    Object.keys(scopesRaw).length === 0
  ) {
    throw new ConfigError('scopes must be a mapping with at least one named scope.');
  }
  const scopes: StoreScope[] = [];
  for (const [name, value] of Object.entries(scopesRaw as Record<string, unknown>)) {
    const where = `scopes.${name}`;
    const s = (value ?? {}) as Record<string, unknown>;
    if (typeof s !== 'object' || Array.isArray(s)) throw new ConfigError(`${where} must be a mapping.`);
    checkKeys(s, SCOPE_KEYS, where);
    const pick = (k: string) => str(s, k, where) ?? str(defaults, k, 'defaults');
    const api = oneOf(`${where}.api`, pick('api'), API_KINDS, SCOPE_DEFAULTS.api);
    const environment = oneOf(
      `${where}.environment`,
      pick('environment'),
      ENVIRONMENT_TYPES,
      SCOPE_DEFAULTS.environment,
    );
    const storefrontOf = () =>
      storefrontFrom(
        {
          url: pick('storefrontUrl'),
          product: pick('storefrontProductPath'),
          search: pick('storefrontSearchPath'),
          category: pick('storefrontCategoryPath'),
        },
        where,
        'storefrontUrl',
      );
    if (api === 'optimizer') {
      // Commerce-only fields in the scope itself are a mistake; the same fields in `defaults` just do not apply.
      const stray = COMMERCE_KEYS.filter((k) => s[k] !== undefined);
      if (stray.includes('apiKey'))
        throw new ConfigError(`${where}: apiKey does not apply: ${PRIVATE_VIEW_MESSAGE}.`);
      if (stray.length > 0)
        throw new ConfigError(
          `${where}: ${stray.join(', ')} do not apply to an optimizer scope (a catalog view has no data space, store codes or customer group).`,
        );
      const viewId = pick('viewId');
      const tenantId = pick('tenantId');
      if (tenantId === undefined)
        throw new ConfigError(`${where}: tenantId is required for an optimizer scope.`);
      if (viewId === undefined) throw new ConfigError(`${where}: viewId is required for an optimizer scope.`);
      const policies = {
        ...policiesFrom(defaults['policies'], 'defaults.policies'),
        ...policiesFrom(s['policies'], `${where}.policies`),
      };
      const priceBookId = pick('priceBookId');
      const storefront = storefrontOf();
      scopes.push(
        finishScope(
          {
            name,
            environment,
            api,
            region: pick('region') ?? OPTIMIZER_REGIONS[0] ?? 'na1',
            tenantId,
            viewId,
            ...(priceBookId === undefined ? {} : { priceBookId }),
            ...(Object.keys(policies).length === 0 ? {} : { policies }),
            ...(storefront === undefined ? {} : { storefront }),
          },
          where,
        ),
      );
      continue;
    }
    const strayOptimizer = OPTIMIZER_KEYS.filter((k) => s[k] !== undefined);
    if (strayOptimizer.length > 0)
      throw new ConfigError(
        `${where}: ${strayOptimizer.join(', ')} only apply with api: optimizer (this scope uses ${api}).`,
      );
    const environmentId = pick('environmentId');
    if (environmentId === undefined)
      throw new ConfigError(`${where}: environmentId is required (in the scope or in defaults).`);
    const apiKey = secretRef(pick('apiKey'), env, where);
    const names = {
      ...groupNames(defaults['customerGroupNames'], 'defaults.customerGroupNames'),
      ...groupNames(s['customerGroupNames'], `${where}.customerGroupNames`),
    };
    const storefront = storefrontOf();
    scopes.push(
      finishScope(
        {
          name,
          environmentId,
          environment,
          api,
          websiteCode: pick('websiteCode') ?? SCOPE_DEFAULTS.websiteCode,
          storeCode: pick('storeCode') ?? SCOPE_DEFAULTS.storeCode,
          storeViewCode: pick('storeViewCode') ?? SCOPE_DEFAULTS.storeViewCode,
          customerGroup: pick('customerGroup') ?? SCOPE_DEFAULTS.customerGroup,
          ...(Object.keys(names).length === 0 ? {} : { customerGroupNames: names }),
          ...(storefront === undefined ? {} : { storefront }),
          ...(apiKey === undefined ? {} : { apiKey }),
        },
        where,
      ),
    );
  }
  const defaultScope =
    typeof root['defaultScope'] === 'string' ? root['defaultScope'] : (scopes[0] as StoreScope).name;
  if (!scopes.some((s) => s.name === defaultScope))
    throw new ConfigError(`defaultScope "${defaultScope}" is not one of the scopes.`);
  const arr = (k: string): string[] | undefined => {
    const v = root[k];
    if (v === undefined) return undefined;
    if (!Array.isArray(v) || v.some((x) => typeof x !== 'string'))
      throw new ConfigError(`${k} must be a list of names.`);
    return v as string[];
  };
  const tools = arr('tools');
  const groups = arr('groups');
  const budget = root['callBudget'];
  if (budget !== undefined && (typeof budget !== 'number' || !Number.isInteger(budget)))
    throw new ConfigError('callBudget must be an integer.');
  return {
    scopes,
    defaultScope,
    ...(tools ? { tools } : {}),
    ...(groups ? { groups } : {}),
    ...(typeof budget === 'number' ? { callBudget: budget } : {}),
  };
}

/** One Commerce Optimizer catalog view from LB_OPTIMIZER_* (ADR-0013): public views only, no key. */
function optimizerFromEnv(
  env: Env,
  rest: Pick<ServerConfig, 'limits' | 'concurrency' | 'cache' | 'logLevel' | 'endpointOverride'>,
): LoadedConfig {
  if (isSet(env['LB_API_KEY']))
    throw new ConfigError(`LB_API_KEY does not apply to LB_API=optimizer. ${PRIVATE_VIEW_MESSAGE}.`);
  const stray = COMMERCE_ENV.filter((k) => isSet(env[k]));
  if (stray.length > 0)
    throw new ConfigError(
      `${stray.join(', ')} do not apply to LB_API=optimizer (a catalog view has no data space, store codes or customer group). Use LB_OPTIMIZER_TENANT_ID, LB_OPTIMIZER_VIEW_ID and the other LB_OPTIMIZER_* settings.`,
    );
  const missing = (['LB_OPTIMIZER_TENANT_ID', 'LB_OPTIMIZER_VIEW_ID'] as const).filter((k) => !isSet(env[k]));
  if (missing.length > 0) return { kind: 'setup', missing, logLevel: rest.logLevel };
  const policies = policiesFrom(env['LB_OPTIMIZER_POLICIES'], 'LB_OPTIMIZER_POLICIES');
  const priceBookId = env['LB_OPTIMIZER_PRICE_BOOK_ID']?.trim();
  const storefront = storefrontFrom(
    {
      url: env['LB_STOREFRONT_URL'],
      product: env['LB_STOREFRONT_PRODUCT_PATH'],
      search: env['LB_STOREFRONT_SEARCH_PATH'],
      category: env['LB_STOREFRONT_CATEGORY_PATH'],
    },
    'Configuration',
    'LB_STOREFRONT_URL',
    true,
  );
  const scope = finishScope(
    {
      name: 'default',
      environment: oneOf(
        'LB_ENVIRONMENT',
        env['LB_ENVIRONMENT'],
        ENVIRONMENT_TYPES,
        SCOPE_DEFAULTS.environment,
      ),
      api: 'optimizer',
      region: env['LB_OPTIMIZER_REGION']?.trim() || OPTIMIZER_REGIONS[0] || 'na1',
      tenantId: (env['LB_OPTIMIZER_TENANT_ID'] as string).trim(),
      viewId: (env['LB_OPTIMIZER_VIEW_ID'] as string).trim(),
      ...(priceBookId ? { priceBookId } : {}),
      ...(policies === undefined ? {} : { policies }),
      ...(storefront === undefined ? {} : { storefront }),
    },
    'Configuration',
  );
  return {
    kind: 'ready',
    source: 'env',
    scopes: [scope],
    defaultScope: 'default',
    tools: list(env['LB_TOOLS']),
    groups: groupsFrom(env),
    ...rest,
  };
}

// ---- Entry point ---------------------------------------------------------------------------------------------------

/** Settings for the single env-mode scope that a configuration file has its own fields for. */
const ENV_SCOPE_ONLY = [
  'LB_CUSTOMER_GROUP_NAMES',
  'LB_STOREFRONT_URL',
  'LB_STOREFRONT_PRODUCT_PATH',
  'LB_STOREFRONT_SEARCH_PATH',
  'LB_STOREFRONT_CATEGORY_PATH',
  'LB_OPTIMIZER_TENANT_ID',
  'LB_OPTIMIZER_VIEW_ID',
  'LB_OPTIMIZER_REGION',
  'LB_OPTIMIZER_PRICE_BOOK_ID',
  'LB_OPTIMIZER_POLICIES',
] as const;

export function loadConfig(
  env: Env,
  readFile: (path: string) => string = (p) => readFileSync(p, 'utf8'),
): LoadedConfig {
  checkUnknownEnv(env);
  const logLevel = oneOf(
    'LB_LOG_LEVEL',
    env['LB_LOG_LEVEL'],
    ['debug', 'info', 'warn', 'error'] as const,
    'info',
  );
  const endpointOverride = endpointOverrideFrom(env);
  const concurrency = int('LB_CONCURRENCY', env['LB_CONCURRENCY'], 5, 25);
  const cache =
    oneOf('LB_CACHE', env['LB_CACHE']?.trim().toLowerCase(), ['on', 'off'] as const, 'on') === 'on';
  const path = env['LB_CONFIG'];
  if (path !== undefined && path !== '') {
    let text: string;
    try {
      text = readFile(path);
    } catch {
      throw new ConfigError(`LB_CONFIG points at a file that cannot be read.`);
    }
    // Scope settings from the environment do not apply to a file's scopes; refuse the ones a user would expect to
    // override something, instead of ignoring them silently.
    const envOnly = ENV_SCOPE_ONLY.filter((k) => isSet(env[k]));
    if (envOnly.length > 0)
      throw new ConfigError(
        `${envOnly.join(', ')} ${envOnly.length === 1 ? 'does' : 'do'} not apply with LB_CONFIG: set the matching field in the file's scopes (or defaults) instead.`,
      );
    const file = parseConfigFile(text, env);
    const defaultScope = env['LB_SCOPE'] && env['LB_SCOPE'] !== '' ? env['LB_SCOPE'] : file.defaultScope;
    if (!file.scopes.some((s) => s.name === defaultScope))
      throw new ConfigError(`LB_SCOPE "${defaultScope}" is not one of the scopes in LB_CONFIG.`);
    let groups = groupsFrom(env);
    if (file.groups && env['LB_GROUPS'] === undefined)
      groups = groupsFrom({ LB_GROUPS: file.groups.join(',') });
    return {
      kind: 'ready',
      source: 'file',
      scopes: file.scopes,
      defaultScope,
      tools: list(env['LB_TOOLS']) ?? file.tools,
      groups,
      limits: limitsFrom(env, file.callBudget),
      concurrency,
      cache,
      logLevel,
      endpointOverride,
    };
  }
  const api = oneOf('LB_API', env['LB_API'], API_KINDS, SCOPE_DEFAULTS.api);
  if (api === 'optimizer')
    return optimizerFromEnv(env, { logLevel, limits: limitsFrom(env), concurrency, cache, endpointOverride });
  const strayOptimizer = OPTIMIZER_ENV.filter((k) => isSet(env[k]));
  if (strayOptimizer.length > 0)
    throw new ConfigError(
      `${strayOptimizer.join(', ')} only apply with LB_API=optimizer (LB_API is ${api}).`,
    );
  const environmentId = env['LB_ENVIRONMENT_ID'];
  const apiKey = env['LB_API_KEY'];
  // A plugin or client that substitutes unset settings leaves them empty: treat that as not configured, so the
  // setup tool explains what is missing instead of every tool failing upstream.
  const missing = [
    ...(environmentId === undefined || environmentId.trim() === '' ? ['LB_ENVIRONMENT_ID'] : []),
    ...(apiKey === undefined || apiKey.trim() === '' ? ['LB_API_KEY'] : []),
  ];
  if (environmentId === undefined || environmentId.trim() === '' || missing.length > 0) {
    return { kind: 'setup', missing, logLevel };
  }
  const names = groupNames(env['LB_CUSTOMER_GROUP_NAMES'], 'LB_CUSTOMER_GROUP_NAMES');
  const storefront = storefrontFrom(
    {
      url: env['LB_STOREFRONT_URL'],
      product: env['LB_STOREFRONT_PRODUCT_PATH'],
      search: env['LB_STOREFRONT_SEARCH_PATH'],
      category: env['LB_STOREFRONT_CATEGORY_PATH'],
    },
    'Configuration',
    'LB_STOREFRONT_URL',
    true,
  );
  const scope = finishScope(
    {
      name: 'default',
      environmentId: environmentId.trim(),
      environment: oneOf(
        'LB_ENVIRONMENT',
        env['LB_ENVIRONMENT'],
        ENVIRONMENT_TYPES,
        SCOPE_DEFAULTS.environment,
      ),
      api,
      websiteCode: env['LB_WEBSITE_CODE'] || SCOPE_DEFAULTS.websiteCode,
      storeCode: env['LB_STORE_CODE'] || SCOPE_DEFAULTS.storeCode,
      storeViewCode: env['LB_STORE_VIEW_CODE'] || SCOPE_DEFAULTS.storeViewCode,
      customerGroup: env['LB_CUSTOMER_GROUP'] || SCOPE_DEFAULTS.customerGroup,
      ...(names === undefined ? {} : { customerGroupNames: names }),
      ...(storefront === undefined ? {} : { storefront }),
      apiKey: apiKeySecret((apiKey ?? '').trim(), 'LB_API_KEY'),
    },
    'Configuration',
  );
  return {
    kind: 'ready',
    source: 'env',
    scopes: [scope],
    defaultScope: 'default',
    tools: list(env['LB_TOOLS']),
    groups: groupsFrom(env),
    limits: limitsFrom(env),
    concurrency,
    cache,
    logLevel,
    endpointOverride,
  };
}
