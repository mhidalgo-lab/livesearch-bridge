// SPDX-License-Identifier: Apache-2.0
// Configuration for stdio mode (docs/guide/configuration.md). Two sources:
//   A. LB_* environment variables: one scope, named "default";
//   B. LB_CONFIG: a YAML file with named scopes; secrets only as ${ENV} references, never inline.
// Every LB_* name is known: an unknown one fails startup with the list of valid names, so a typo never silently
// changes what the server searches as. Secrets never come from command-line flags.
import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import { posix, win32 } from 'node:path';
import {
  type AdminCredential,
  AdminKeyTooSmallError,
  API_KINDS,
  DEFAULT_GROUPS,
  DEFAULT_WRITES_PER_HOUR,
  DEPRECATED_CONFIG,
  type DeprecatedConfig,
  deprecationWarnings,
  ENVIRONMENT_TYPES,
  groupNameProblems,
  importAdminPrivateKey,
  isApiKey,
  type Limits,
  OPTIMIZER_REGIONS,
  type OtlpSettings,
  PEM_PROBLEM_TEXT,
  parseAdminUrl,
  parseGroupNames,
  parsePkcs8Pem,
  parsePolicies,
  parseStorefrontUrl,
  patternProblem,
  policyProblems,
  type RawScope,
  SCOPE_DEFAULTS,
  Secret,
  type Storefront,
  type StoreScope,
  scopeProblems,
  TOOL_GROUPS,
  type ToolGroup,
} from '@livesearch-bridge/core';
import {
  ConfigError,
  type Env,
  endpointOverrideFrom,
  IGNORED_PREFIXES,
  int,
  limitsFrom,
  list,
  oneOf,
  otlpFrom,
} from '@livesearch-bridge/http-app';
import { parse as parseYaml, YAMLParseError } from 'yaml';
import {
  type CommandRunner,
  KEYCHAIN_NAME_RE,
  KEYCHAIN_PROBLEM_TEXT,
  type KeychainResult,
  readKeychain,
  systemRunner,
} from './keychain.ts';
import { defaultWritesDbPath } from './writes.ts';

export const ENV_KEYS = [
  'LB_CONFIG',
  'LB_SCOPE',
  'LB_ENVIRONMENT_ID',
  'LB_API_KEY',
  'LB_API_KEY_KEYCHAIN',
  'LB_ADMIN_API_KEY',
  'LB_ADMIN_API_KEY_KEYCHAIN',
  'LB_ADMIN_PRIVATE_KEY_FILE',
  'LB_ADMIN_GATEWAY',
  'LB_ADMIN_URL',
  'LB_ADMIN_WRITES',
  'LB_WRITES',
  'LB_WRITES_PER_HOUR',
  'LB_WRITES_DB',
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
  'LB_TASKS',
  'LB_APPS',
  'LB_TEST_ENDPOINT',
  'LB_OTLP_ENDPOINT',
  'LB_OTLP_HEADERS',
] as const;

export {
  allowedHostsFrom,
  allowedOriginsFrom,
  ConfigError,
  type Env,
  endpointOverrideFrom,
  IGNORED_PREFIXES,
  int,
  limitsFrom,
  list,
  oneOf,
} from '@livesearch-bridge/http-app';
export { SCOPE_DEFAULTS };

/** The write settings (ADR-0021). The other switches are the `writes` group and the scope's admin block. */
export interface WritesConfig {
  /** `LB_WRITES=on`. */
  readonly enabled: boolean;
  /** Somebody asked for a scope that allows writes, with or without an admin credential (for the warnings). */
  readonly scopeRequested: boolean;
  readonly perHour: number;
  readonly dbPath: string;
}

/** The most `LB_WRITES_PER_HOUR` may be. */
export const MAX_WRITES_PER_HOUR = 1000;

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
  /** `LB_TASKS`: long read tools run as MCP tasks for clients that support them (ADR-0025). Absent: on. */
  readonly tasks?: boolean;
  /** `LB_APPS`: the MCP Apps view for clients that can render it (ADR-0025). Absent: on. */
  readonly apps?: boolean;
  /** Absent: writes are off. */
  readonly writes?: WritesConfig;
  /** Absent: telemetry is off (ADR-0023). */
  readonly otlp?: OtlpSettings;
  /** Where each configured key was read from (`doctor` prints it). Names of settings and entries, never a key. */
  readonly keySources?: readonly KeySource[];
  /** One line for each deprecated setting in use (names only). */
  readonly deprecations?: readonly string[];
}

export interface KeySource {
  readonly scope: string;
  readonly key: 'API key' | 'admin API key';
  readonly source: string;
}

/**
 * Credentials are missing and nothing else is wrong (ADR-0024): the server starts so clients and registries can list
 * what it offers, and every call says what to set.
 */
export interface SetupConfig {
  readonly kind: 'setup';
  /** Names of the settings that are missing, for the setup message (never values). */
  readonly missing: readonly string[];
  readonly logLevel: 'debug' | 'info' | 'warn' | 'error';
  /**
   * Everything else, validated like a ready configuration, with placeholders where a value is missing. It is never
   * used to send a request, and the host offers no admin or write tool from it.
   */
  readonly preview: ServerConfig;
  /** As in `ServerConfig`. */
  readonly deprecations?: readonly string[];
}

/** Stands for a missing id in a preview; the server never sends anything while in setup mode. */
const PLACEHOLDER = 'not-configured';

export type LoadedConfig = ServerConfig | SetupConfig;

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
  'LB_API_KEY_KEYCHAIN',
  'LB_ADMIN_API_KEY',
  'LB_ADMIN_API_KEY_KEYCHAIN',
  'LB_ADMIN_PRIVATE_KEY_FILE',
  'LB_ADMIN_GATEWAY',
  'LB_ADMIN_URL',
  'LB_ADMIN_WRITES',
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
  'apiKeyKeychain',
  'websiteCode',
  'storeCode',
  'storeViewCode',
  'customerGroup',
  'customerGroupNames',
  'admin',
  'adminUrl',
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

/** The Commerce admin URL of a scope (deep links, P7-09), normalised; absent when not given. */
function adminUrlFrom(raw: string | undefined, where: string): string | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  const parsed = parseAdminUrl(raw);
  if ('problem' in parsed) throw new ConfigError(`${where}: ${parsed.problem}.`);
  return parsed.url;
}

function groupsFrom(env: Env): ToolGroup[] {
  const names = list(env['LB_GROUPS']);
  if (names === undefined) return [...DEFAULT_GROUPS];
  const unknown = names.filter((g) => !(TOOL_GROUPS as readonly string[]).includes(g));
  if (unknown.length > 0)
    throw new ConfigError(
      `Unknown group(s) in LB_GROUPS: ${unknown.join(', ')}. Valid: ${TOOL_GROUPS.join(', ')}.`,
    );
  return names as ToolGroup[];
}

// ---- Writes (ADR-0021) ---------------------------------------------------------------------------------------------

/** An on/off setting; unset or empty is off. */
const onOff = (env: Env, name: string): boolean =>
  oneOf(name, env[name]?.trim().toLowerCase(), ['on', 'off'] as const, 'off') === 'on';

/** The settings that are not a scope's. Values are checked even when writes are off, so a typo never waits. */
function writesFrom(env: Env, scopeRequested: boolean, platform: NodeJS.Platform): { writes?: WritesConfig } {
  const enabled = onOff(env, 'LB_WRITES');
  const perHour = int(
    'LB_WRITES_PER_HOUR',
    env['LB_WRITES_PER_HOUR'],
    DEFAULT_WRITES_PER_HOUR,
    MAX_WRITES_PER_HOUR,
  );
  const given = env['LB_WRITES_DB']?.trim();
  // An MCP client starts the server in a directory the person does not choose: a relative path would move.
  if (given && !(platform === 'win32' ? win32 : posix).isAbsolute(given))
    throw new ConfigError('LB_WRITES_DB must be an absolute path.');
  if (!enabled && !scopeRequested) return {};
  return {
    writes: { enabled, scopeRequested, perHour, dbPath: given || defaultWritesDbPath(env, platform) },
  };
}

/** The four switches of this configuration, and the startup warning when only some of them are set. */
export function writeSwitches(config: ServerConfig): {
  group: boolean;
  credential: boolean;
  scope: boolean;
  enabled: boolean;
  missing: readonly string[];
} {
  const commerce = config.scopes.flatMap((s) => (s.api === 'optimizer' ? [] : [s]));
  const group = config.groups.includes('writes');
  const credential = commerce.some((s) => s.admin !== undefined);
  const scope = commerce.some((s) => s.admin?.writes === true) || config.writes?.scopeRequested === true;
  const enabled = config.writes?.enabled === true;
  const file = config.source === 'file';
  const missing = [
    ...(group ? [] : ['the writes group (add writes to LB_GROUPS)']),
    ...(credential
      ? []
      : [
          file
            ? 'an admin credential (admin: apiKey and privateKeyFile in a scope)'
            : 'the admin credential (LB_ADMIN_API_KEY and LB_ADMIN_PRIVATE_KEY_FILE)',
        ]),
    ...(scope
      ? []
      : [
          file
            ? "a scope that allows writes (writes: true in a scope's admin block)"
            : 'a scope that allows writes (LB_ADMIN_WRITES=on)',
        ]),
    ...(enabled ? [] : ['LB_WRITES=on']),
  ];
  return { group, credential, scope, enabled, missing };
}

/** One line when writes were asked for but cannot be offered; undefined when all or nothing is set. */
export function writeSwitchWarning(config: ServerConfig): string | undefined {
  const s = writeSwitches(config);
  if (!(s.group || s.enabled || s.scope) || s.missing.length === 0) return undefined;
  return `Writes are off: missing ${s.missing.join('; ')}.`;
}

// ---- Admin credential (ADR-0020) -----------------------------------------------------------------------------------

/** The most a private key file may hold: a 4096-bit RSA PKCS#8 PEM is about 3.3 KiB. */
const MAX_KEY_FILE_BYTES = 64 * 1024;

/** What reading a key file gives back: its text and its permission bits. */
export interface KeyFile {
  readonly text: string;
  readonly mode: number;
}

export type KeyFileReader = (path: string) => KeyFile;

/**
 * Reads a private key file with one open: the descriptor is checked (a regular file, not too large) and read, so the
 * file whose mode is judged is the file whose bytes are used (no check-then-read gap).
 */
export const readKeyFile: KeyFileReader = (path) => {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > MAX_KEY_FILE_BYTES) throw new Error('not a regular file of a sane size');
    return { text: readFileSync(fd, 'utf8'), mode: st.mode };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
};

export interface LoadOptions {
  readonly readKey?: KeyFileReader;
  /** Receives warnings (default: stderr). Never a key. */
  readonly warn?: (message: string) => void;
  /** Platform whose permission bits mean something (tests); default: the running one. */
  readonly platform?: NodeJS.Platform;
  /** Runs the keychain tool (tests); default: the system's, with no shell. */
  readonly runCommand?: CommandRunner;
  /** The deprecated names (tests); default: the registry of core. */
  readonly deprecated?: readonly DeprecatedConfig[];
}

const resolveOptions = (o: LoadOptions): Required<LoadOptions> => ({
  readKey: o.readKey ?? readKeyFile,
  warn: o.warn ?? ((m) => process.stderr.write(`livesearch-bridge: warning: ${m}\n`)),
  platform: o.platform ?? process.platform,
  runCommand: o.runCommand ?? systemRunner,
  deprecated: o.deprecated ?? DEPRECATED_CONFIG,
});

// ---- Keychain (ADR-0024) -------------------------------------------------------------------------------------------

/** Reads an entry once per load, whichever scopes ask for it. */
type KeychainLookup = (name: string, setting: string) => KeychainResult;

function keychainLookup(env: Env, opts: Required<LoadOptions>): KeychainLookup {
  const seen = new Map<string, KeychainResult>();
  return (name, setting) => {
    if (!KEYCHAIN_NAME_RE.test(name))
      throw new ConfigError(
        `${setting} must be an entry name: 1 to 128 letters, digits, - _ . or @, starting with a letter or digit.`,
      );
    let result = seen.get(name);
    if (result === undefined) {
      result = readKeychain(name, { platform: opts.platform, run: opts.runCommand, env });
      seen.set(name, result);
    }
    return result;
  };
}

interface ResolvedKey {
  readonly key?: Secret;
  /** Where it was read, or why there is none; undefined when nothing names one. */
  readonly source?: string;
}

/**
 * A key from the keychain entry when one is named, else (or when that entry cannot be read) from the environment.
 * `envName` is only for messages; `envValue` is what that variable holds.
 */
function resolveKey(
  spec: {
    readonly entry: string | undefined;
    readonly setting: string;
    readonly envName: string;
    readonly envValue: string | undefined;
  },
  lookup: KeychainLookup,
  warn: (message: string) => void,
): ResolvedKey & { readonly keychainProblem?: string } {
  const value = spec.envValue?.trim();
  const fromEnv = (): ResolvedKey =>
    value ? { key: apiKeySecret(value, spec.envName), source: `environment (${spec.envName})` } : {};
  if (spec.entry === undefined) return fromEnv();
  const found = lookup(spec.entry, spec.setting);
  if (found.ok) {
    if (value) warn(`${spec.envName} is set but not used: ${spec.setting} takes the key from the keychain.`);
    return {
      key: apiKeySecret(found.value, `${spec.setting} (keychain entry "${spec.entry}")`),
      source: `keychain (entry "${spec.entry}")`,
    };
  }
  const problem = `keychain entry "${spec.entry}": ${KEYCHAIN_PROBLEM_TEXT[found.problem]}`;
  const fallback = fromEnv();
  if (fallback.key === undefined) return { keychainProblem: problem };
  warn(`${spec.setting}: ${problem}. Using ${spec.envName}.`);
  return { key: fallback.key, source: `${fallback.source}, because of the ${problem}` };
}

export const ADMIN_KEYS = ['apiKey', 'apiKeyKeychain', 'privateKeyFile', 'gateway', 'writes'] as const;

interface AdminSettings {
  readonly apiKey: Secret | undefined;
  readonly privateKeyFile: string | undefined;
  readonly gateway: string | undefined;
}

/** Builds the credential from its settings: both secrets or neither, the PEM read once and checked. */
function adminFrom(
  raw: AdminSettings,
  names: { readonly apiKey: string; readonly file: string; readonly gateway: string },
  where: string,
  opts: Required<LoadOptions>,
  writes = false,
): AdminCredential | undefined {
  const { apiKey, privateKeyFile, gateway } = raw;
  if (apiKey === undefined && privateKeyFile === undefined) {
    if (gateway !== undefined)
      throw new ConfigError(
        `${where}: ${names.gateway} is set but there is no admin credential (${names.apiKey} and ${names.file}).`,
      );
    return undefined;
  }
  if (apiKey === undefined)
    throw new ConfigError(
      `${where}: ${names.file} is set but ${names.apiKey} is not: the admin credential needs both.`,
    );
  if (privateKeyFile === undefined)
    throw new ConfigError(
      `${where}: ${names.apiKey} is set but ${names.file} is not: the admin credential needs both.`,
    );
  let file: KeyFile;
  try {
    file = opts.readKey(privateKeyFile);
  } catch {
    throw new ConfigError(
      `${where}: ${names.file} points at a file that cannot be read (it must be a regular file).`,
    );
  }
  if (opts.platform !== 'win32' && (file.mode & 0o077) !== 0) {
    opts.warn(
      `${names.file}: the private key file is readable by group or others (mode ${(file.mode & 0o777).toString(8)}). It can change every data space of its Commerce project: run chmod 600 on it.`,
    );
  }
  const pem = parsePkcs8Pem(file.text);
  if (!pem.ok) throw new ConfigError(`${where}: ${names.file}: ${PEM_PROBLEM_TEXT[pem.problem]}.`);
  return {
    apiKey,
    privateKey: new Secret(file.text),
    gateway: oneOf(names.gateway, gateway, ENVIRONMENT_TYPES, 'production'),
    ...(writes ? { writes: true } : {}),
  };
}

/**
 * Checks, at start, that WebCrypto can import every admin private key as RSASSA-PKCS1-v1_5 with SHA-256, so a wrong
 * key fails here, naming the scope, and not at the first admin call.
 */
export async function verifyAdminKeys(config: LoadedConfig): Promise<void> {
  const scopes = config.kind === 'ready' ? config.scopes : config.preview.scopes;
  for (const scope of scopes) {
    if (scope.api === 'optimizer' || scope.admin === undefined) continue;
    const pem = parsePkcs8Pem(scope.admin.privateKey.reveal());
    try {
      if (!pem.ok) throw new Error('not PKCS#8');
      await importAdminPrivateKey(pem.der);
    } catch (err) {
      if (err instanceof AdminKeyTooSmallError)
        throw new ConfigError(`Scope "${scope.name}": ${err.message}.`);
      throw new ConfigError(
        `Scope "${scope.name}": the admin private key is not an RSA key that can sign with RS256 (RSASSA-PKCS1-v1_5, SHA-256). Use the private key of the Services Connector key pair as a PKCS#8 PEM.`,
      );
    }
  }
}

// ---- YAML file -----------------------------------------------------------------------------------------------------

export const FILE_KEYS = ['defaults', 'scopes', 'defaultScope', 'tools', 'groups', 'callBudget'];
export const SCOPE_KEYS = [
  'apiKeyKeychain',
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
  'admin',
  'adminUrl',
  'storefrontUrl',
  'storefrontProductPath',
  'storefrontSearchPath',
  'storefrontCategoryPath',
];
const ENV_REF_RE = /^\$\{([A-Z][A-Z0-9_]{0,63})\}$/;

/**
 * Unknown keys for a message. A key pasted on the wrong side of a colon becomes a name, so only what looks like a
 * mistyped setting is quoted (short words of letters); the rest is counted.
 */
function unknownKeys(unknown: readonly string[]): string {
  const shown = unknown.filter((k) => /^[A-Za-z]{1,24}$/.test(k));
  const hidden = unknown.length - shown.length;
  return [
    ...shown,
    ...(hidden === 0
      ? []
      : [`${hidden} not shown because it could hold a pasted value (is a space missing after a colon?)`]),
  ].join(', ');
}

function checkKeys(obj: Record<string, unknown>, allowed: readonly string[], where: string): void {
  const unknown = Object.keys(obj).filter((k) => !allowed.includes(k));
  if (unknown.some((k) => /token|jwt|private|signing|secret/i.test(k)))
    throw new ConfigError(`${where}: ${PRIVATE_VIEW_MESSAGE}.`);
  if (unknown.length > 0)
    throw new ConfigError(`${where}: unknown key(s) ${unknownKeys(unknown)}. Valid: ${allowed.join(', ')}.`);
}

function str(obj: Record<string, unknown>, key: string, where: string): string | undefined {
  const v = obj[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v === 'number' && key === 'customerGroup') return String(v);
  if (typeof v !== 'string') throw new ConfigError(`${where}.${key} must be a string.`);
  return v;
}

/** A key as a `Secret`, or a configuration error that names the setting, never the value. */
function apiKeySecret(value: string, setting: string): Secret {
  if (!isApiKey(value))
    throw new ConfigError(
      `${setting} does not look like an API key: 8 to 512 visible ASCII characters, no spaces.`,
    );
  return new Secret(value);
}

/**
 * The key of a scope from the file: a keychain entry name, a `${NAME}` reference, or both (the entry wins). A literal
 * key in the file is refused: files get copied and committed.
 */
function fileKey(
  value: string | undefined,
  entry: string | undefined,
  env: Env,
  where: string,
  lookup: KeychainLookup,
  warn: (message: string) => void,
): ResolvedKey {
  const name = value === undefined ? undefined : ENV_REF_RE.exec(value)?.[1];
  if (value !== undefined && name === undefined) {
    throw new ConfigError(
      `${where}.apiKey must be an environment reference such as \${LB_API_KEY}, never the key itself.`,
    );
  }
  const resolved = resolveKey(
    {
      entry,
      setting: `${where}.apiKeyKeychain`,
      envName: name ?? '',
      envValue: name === undefined ? undefined : env[name],
    },
    lookup,
    warn,
  );
  if (resolved.key !== undefined) return resolved;
  if (name !== undefined)
    throw new ConfigError(
      `${where}.apiKey refers to ${name}, which is not set${resolved.keychainProblem ? ` (${resolved.keychainProblem})` : ''}.`,
    );
  if (resolved.keychainProblem !== undefined)
    throw new ConfigError(
      `${where}.apiKeyKeychain: ${resolved.keychainProblem}, and the scope names no environment variable to fall back to.`,
    );
  return {};
}

/** The `admin:` mapping of a scope (or of `defaults`): the key from the environment, the private key as a file path. */
function adminFromFile(
  raw: unknown,
  env: Env,
  where: string,
  opts: Required<LoadOptions>,
  onWrites: () => void,
  lookup: KeychainLookup,
  onSource: (source: string) => void,
): AdminCredential | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw))
    throw new ConfigError(
      `${where} must be a mapping with apiKey or apiKeyKeychain, privateKeyFile, gateway and writes.`,
    );
  const a = raw as Record<string, unknown>;
  const unknown = Object.keys(a).filter((k) => !(ADMIN_KEYS as readonly string[]).includes(k));
  if (unknown.some((k) => /^(?:.*(?:private|secret).*|.*key)$/i.test(k) && k !== 'apiKey'))
    throw new ConfigError(
      `${where}: the private key is never a configuration value: give privateKeyFile, the path of its PEM file.`,
    );
  if (unknown.length > 0)
    throw new ConfigError(
      `${where}: unknown key(s) ${unknownKeys(unknown)}. Valid: ${ADMIN_KEYS.join(', ')}.`,
    );
  const text = (k: string): string | undefined => {
    const v = a[k];
    if (v === undefined || v === null) return undefined;
    if (typeof v !== 'string') throw new ConfigError(`${where}.${k} must be a string.`);
    return v;
  };
  const writes = a['writes'] ?? false;
  if (typeof writes !== 'boolean') throw new ConfigError(`${where}.writes must be true or false.`);
  if (writes) onWrites();
  const resolved = fileKey(text('apiKey'), text('apiKeyKeychain'), env, where, lookup, opts.warn);
  if (resolved.source !== undefined) onSource(resolved.source);
  return adminFrom(
    {
      apiKey: resolved.key,
      privateKeyFile: text('privateKeyFile'),
      gateway: text('gateway'),
    },
    { apiKey: `${where}.apiKey`, file: `${where}.privateKeyFile`, gateway: `${where}.gateway` },
    where,
    opts,
    writes,
  );
}

/** Where and what, in the parser's error code. Its message is left out: it can quote the file, and so a pasted key. */
function yamlProblem(error: unknown): string {
  // The parser throws a plain ReferenceError for an alias it cannot resolve or refuses to expand.
  if (error instanceof ReferenceError) return ': it uses a YAML alias (*name) that cannot be resolved';
  if (!(error instanceof YAMLParseError)) return '';
  const at = error.linePos?.[0];
  return `: ${error.code}${at === undefined ? '' : ` at line ${at.line}, column ${at.col}`}`;
}

export function parseConfigFile(
  text: string,
  env: Env,
  loadOptions: LoadOptions = {},
): {
  scopes: StoreScope[];
  defaultScope: string;
  tools?: string[];
  groups?: string[];
  callBudget?: number;
  /** A scope's admin block says `writes: true`. */
  writesRequested?: true;
  keySources: KeySource[];
  /** Warnings for the deprecated keys the file uses. */
  deprecations: string[];
} {
  let writesRequested = false;
  const keySources: KeySource[] = [];
  const opts = resolveOptions(loadOptions);
  const keyReads = new Map<string, KeyFile>();
  const cachedOpts: Required<LoadOptions> = {
    ...opts,
    readKey: (path) => {
      let f = keyReads.get(path);
      if (f === undefined) {
        f = opts.readKey(path);
        keyReads.set(path, f);
      }
      return f;
    },
  };
  let doc: unknown;
  try {
    // The parser's own warnings quote the file, so they are off.
    doc = parseYaml(text, { maxAliasCount: 0, logLevel: 'error' });
  } catch (e) {
    throw new ConfigError(`LB_CONFIG is not valid YAML${yamlProblem(e)}.`);
  }
  if (doc === null || typeof doc !== 'object' || Array.isArray(doc))
    throw new ConfigError('LB_CONFIG must be a YAML mapping.');
  const root = doc as Record<string, unknown>;
  checkKeys(root, FILE_KEYS, 'LB_CONFIG');
  const defaults = (root['defaults'] ?? {}) as Record<string, unknown>;
  if (typeof defaults !== 'object' || Array.isArray(defaults))
    throw new ConfigError('defaults must be a mapping.');
  checkKeys(defaults, SCOPE_KEYS, 'defaults');
  const lookup = keychainLookup(env, opts);
  // One warning per setting, however many scopes inherit it.
  const warned = new Set<string>();
  const warnOnce = (message: string): void => {
    if (!warned.has(message)) opts.warn(message);
    warned.add(message);
  };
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
    // A scope that names a key either way replaces both of the defaults' settings. An empty value (null) names nothing.
    const own = s['apiKey'] != null || s['apiKeyKeychain'] != null;
    const from = own ? s : defaults;
    const fromWhere = own ? where : 'defaults';
    const resolved = fileKey(
      str(from, 'apiKey', fromWhere),
      str(from, 'apiKeyKeychain', fromWhere),
      env,
      where,
      lookup,
      warnOnce,
    );
    const apiKey = resolved.key;
    if (resolved.source !== undefined)
      keySources.push({ scope: name, key: 'API key', source: resolved.source });
    const admin = adminFromFile(
      s['admin'] ?? defaults['admin'],
      env,
      `${where}.admin`,
      { ...cachedOpts, warn: warnOnce },
      () => {
        writesRequested = true;
      },
      lookup,
      (source) => keySources.push({ scope: name, key: 'admin API key', source }),
    );
    const names = {
      ...groupNames(defaults['customerGroupNames'], 'defaults.customerGroupNames'),
      ...groupNames(s['customerGroupNames'], `${where}.customerGroupNames`),
    };
    const storefront = storefrontOf();
    const adminUrl = adminUrlFrom(pick('adminUrl'), `${where}.adminUrl`);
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
          ...(admin === undefined ? {} : { admin }),
          ...(adminUrl === undefined ? {} : { adminUrl }),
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
    ...(writesRequested ? { writesRequested: true as const } : {}),
    keySources,
    deprecations: deprecationWarnings({ yaml: root }, opts.deprecated),
  };
}

/** One Commerce Optimizer catalog view from LB_OPTIMIZER_* (ADR-0013): public views only, no key. */
function optimizerFromEnv(
  env: Env,
  rest: Pick<ServerConfig, 'limits' | 'concurrency' | 'cache' | 'logLevel' | 'endpointOverride' | 'writes'>,
): LoadedConfig {
  if (isSet(env['LB_API_KEY']))
    throw new ConfigError(`LB_API_KEY does not apply to LB_API=optimizer. ${PRIVATE_VIEW_MESSAGE}.`);
  const stray = COMMERCE_ENV.filter((k) => isSet(env[k]));
  if (stray.length > 0)
    throw new ConfigError(
      `${stray.join(', ')} do not apply to LB_API=optimizer (a catalog view has no data space, store codes or customer group). Use LB_OPTIMIZER_TENANT_ID, LB_OPTIMIZER_VIEW_ID and the other LB_OPTIMIZER_* settings.`,
    );
  const missing = (['LB_OPTIMIZER_TENANT_ID', 'LB_OPTIMIZER_VIEW_ID'] as const).filter((k) => !isSet(env[k]));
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
      tenantId: env['LB_OPTIMIZER_TENANT_ID']?.trim() || PLACEHOLDER,
      viewId: env['LB_OPTIMIZER_VIEW_ID']?.trim() || PLACEHOLDER,
      ...(priceBookId ? { priceBookId } : {}),
      ...(policies === undefined ? {} : { policies }),
      ...(storefront === undefined ? {} : { storefront }),
    },
    'Configuration',
  );
  const ready: ServerConfig = {
    kind: 'ready',
    source: 'env',
    scopes: [scope],
    defaultScope: 'default',
    tools: list(env['LB_TOOLS']),
    groups: groupsFrom(env),
    ...rest,
  };
  return missing.length > 0 ? { kind: 'setup', missing, logLevel: rest.logLevel, preview: ready } : ready;
}

// ---- Entry point ---------------------------------------------------------------------------------------------------

/** Settings for the single env-mode scope that a configuration file has its own fields for. */
const ENV_SCOPE_ONLY = [
  'LB_API_KEY_KEYCHAIN',
  'LB_ADMIN_API_KEY_KEYCHAIN',
  'LB_ADMIN_PRIVATE_KEY_FILE',
  'LB_ADMIN_GATEWAY',
  'LB_ADMIN_URL',
  'LB_ADMIN_WRITES',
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
  loadOptions: LoadOptions = {},
): LoadedConfig {
  const config = loadScopes(env, readFile, loadOptions);
  const otlp = otlpFrom(env);
  const on = (name: 'LB_TASKS' | 'LB_APPS'): boolean =>
    oneOf(name, env[name]?.trim().toLowerCase(), ['on', 'off'] as const, 'on') === 'on';
  const switches = { tasks: on('LB_TASKS'), apps: on('LB_APPS') };
  const deprecations = [
    ...deprecationWarnings({ env }, loadOptions.deprecated),
    ...(config.deprecations ?? []),
  ];
  return config.kind === 'ready'
    ? { ...config, ...switches, ...(otlp === undefined ? {} : { otlp }), deprecations }
    : { ...config, deprecations };
}

function loadScopes(env: Env, readFile: (path: string) => string, loadOptions: LoadOptions): LoadedConfig {
  const opts = resolveOptions(loadOptions);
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
    const file = parseConfigFile(text, env, opts);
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
      ...writesFrom(env, file.writesRequested === true, opts.platform),
      keySources: file.keySources,
      deprecations: file.deprecations,
    };
  }
  const api = oneOf('LB_API', env['LB_API'], API_KINDS, SCOPE_DEFAULTS.api);
  if (api === 'optimizer')
    return optimizerFromEnv(env, {
      logLevel,
      limits: limitsFrom(env),
      concurrency,
      cache,
      endpointOverride,
      ...writesFrom(env, false, opts.platform),
    });
  const strayOptimizer = OPTIMIZER_ENV.filter((k) => isSet(env[k]));
  if (strayOptimizer.length > 0)
    throw new ConfigError(
      `${strayOptimizer.join(', ')} only apply with LB_API=optimizer (LB_API is ${api}).`,
    );
  const environmentId = env['LB_ENVIRONMENT_ID'];
  const lookup = keychainLookup(env, opts);
  const storefrontKey = resolveKey(
    {
      entry: env['LB_API_KEY_KEYCHAIN']?.trim() || undefined,
      setting: 'LB_API_KEY_KEYCHAIN',
      envName: 'LB_API_KEY',
      envValue: env['LB_API_KEY'],
    },
    lookup,
    opts.warn,
  );
  // A plugin or client that substitutes unset settings leaves them empty: treat that as not configured, so the
  // server explains what is missing instead of every tool failing upstream. The rest is still validated below.
  const missing = [
    ...(isSet(environmentId) ? [] : ['LB_ENVIRONMENT_ID']),
    ...(storefrontKey.key === undefined
      ? [
          storefrontKey.keychainProblem === undefined
            ? 'LB_API_KEY'
            : `LB_API_KEY (${storefrontKey.keychainProblem})`,
        ]
      : []),
  ];
  const names = groupNames(env['LB_CUSTOMER_GROUP_NAMES'], 'LB_CUSTOMER_GROUP_NAMES');
  const adminWrites = onOff(env, 'LB_ADMIN_WRITES');
  const adminKey = resolveKey(
    {
      entry: env['LB_ADMIN_API_KEY_KEYCHAIN']?.trim() || undefined,
      setting: 'LB_ADMIN_API_KEY_KEYCHAIN',
      envName: 'LB_ADMIN_API_KEY',
      envValue: env['LB_ADMIN_API_KEY'],
    },
    lookup,
    opts.warn,
  );
  if (adminKey.keychainProblem !== undefined)
    throw new ConfigError(
      `LB_ADMIN_API_KEY_KEYCHAIN: ${adminKey.keychainProblem}, and LB_ADMIN_API_KEY is not set to fall back to.`,
    );
  const adminFile = env['LB_ADMIN_PRIVATE_KEY_FILE']?.trim();
  const admin = adminFrom(
    {
      apiKey: adminKey.key,
      privateKeyFile: adminFile ? adminFile : undefined,
      gateway: env['LB_ADMIN_GATEWAY']?.trim() || undefined,
    },
    { apiKey: 'LB_ADMIN_API_KEY', file: 'LB_ADMIN_PRIVATE_KEY_FILE', gateway: 'LB_ADMIN_GATEWAY' },
    'Configuration',
    opts,
    adminWrites,
  );
  const adminUrl = adminUrlFrom(env['LB_ADMIN_URL'], 'LB_ADMIN_URL');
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
      environmentId: isSet(environmentId) ? environmentId.trim() : PLACEHOLDER,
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
      ...(storefrontKey.key === undefined ? {} : { apiKey: storefrontKey.key }),
      ...(admin === undefined ? {} : { admin }),
      ...(adminUrl === undefined ? {} : { adminUrl }),
    },
    'Configuration',
  );
  const ready: ServerConfig = {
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
    ...writesFrom(env, adminWrites, opts.platform),
    keySources: (
      [
        ['API key', storefrontKey.source],
        ['admin API key', adminKey.source],
      ] as const
    ).flatMap(([key, source]) => (source === undefined ? [] : [{ scope: 'default', key, source }])),
  };
  return missing.length > 0 ? { kind: 'setup', missing, logLevel, preview: ready } : ready;
}
