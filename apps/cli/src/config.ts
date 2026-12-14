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
  HARD_LIMITS,
  isLoopbackEndpoint,
  type Limits,
  NOT_LOGGED_IN_GROUP,
  Secret,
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

function finishScope(raw: Omit<StoreScope, 'credentialId'>, where: string): StoreScope {
  const problems = scopeProblems(raw);
  if (problems.length > 0) throw new ConfigError(`${where}: ${problems.join('; ')}.`);
  return { ...raw, credentialId: `scope:${raw.name}` };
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
  'environmentId',
  'apiKey',
  'environment',
  'api',
  'websiteCode',
  'storeCode',
  'storeViewCode',
  'customerGroup',
];
const ENV_REF_RE = /^\$\{([A-Z][A-Z0-9_]{0,63})\}$/;

function checkKeys(obj: Record<string, unknown>, allowed: readonly string[], where: string): void {
  const unknown = Object.keys(obj).filter((k) => !allowed.includes(k));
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
  return new Secret(resolved);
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
    const environmentId = pick('environmentId');
    if (environmentId === undefined)
      throw new ConfigError(`${where}: environmentId is required (in the scope or in defaults).`);
    const apiKey = secretRef(pick('apiKey'), env, where);
    scopes.push(
      finishScope(
        {
          name,
          environmentId,
          environment: oneOf(
            `${where}.environment`,
            pick('environment'),
            ENVIRONMENT_TYPES,
            SCOPE_DEFAULTS.environment,
          ),
          api: oneOf(`${where}.api`, pick('api'), API_KINDS, SCOPE_DEFAULTS.api),
          websiteCode: pick('websiteCode') ?? SCOPE_DEFAULTS.websiteCode,
          storeCode: pick('storeCode') ?? SCOPE_DEFAULTS.storeCode,
          storeViewCode: pick('storeViewCode') ?? SCOPE_DEFAULTS.storeViewCode,
          customerGroup: pick('customerGroup') ?? SCOPE_DEFAULTS.customerGroup,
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

// ---- Entry point ---------------------------------------------------------------------------------------------------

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
  const cache = oneOf('LB_CACHE', env['LB_CACHE'], ['on', 'off'] as const, 'on') === 'on';
  const path = env['LB_CONFIG'];
  if (path !== undefined && path !== '') {
    let text: string;
    try {
      text = readFile(path);
    } catch {
      throw new ConfigError(`LB_CONFIG points at a file that cannot be read.`);
    }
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
      api: oneOf('LB_API', env['LB_API'], API_KINDS, SCOPE_DEFAULTS.api),
      websiteCode: env['LB_WEBSITE_CODE'] || SCOPE_DEFAULTS.websiteCode,
      storeCode: env['LB_STORE_CODE'] || SCOPE_DEFAULTS.storeCode,
      storeViewCode: env['LB_STORE_VIEW_CODE'] || SCOPE_DEFAULTS.storeViewCode,
      customerGroup: env['LB_CUSTOMER_GROUP'] || SCOPE_DEFAULTS.customerGroup,
      apiKey: new Secret((apiKey ?? '').trim()),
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
