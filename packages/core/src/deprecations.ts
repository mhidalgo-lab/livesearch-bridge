// SPDX-License-Identifier: Apache-2.0
// Deprecated configuration names (ADR-0027, docs/guide/versioning.md): one list for stdio, `serve`, the Worker and
// `doctor`, so a renamed or retired setting is announced the same way everywhere until it is removed. Only names are
// reported, never values: a deprecated variable may hold a secret (hard rule 4).

/** `env`: an environment variable or Worker setting. `yaml`: a key of the `LB_CONFIG` file. `flag`: a CLI option. */
export type DeprecatedConfigKind = 'env' | 'yaml' | 'flag';

export interface DeprecatedConfig {
  readonly kind: DeprecatedConfigKind;
  /**
   * `env`: the variable. `yaml`: the path from the root of the file, `*` standing for any one key
   * (`scopes.*.oldKey`). `flag`: the option without its dashes.
   */
  readonly name: string;
  /** What to use instead, as a person would type it, or a short phrase when there is nothing to set. */
  readonly replacement: string;
  /** The release that deprecates it, `x.y.z`. May be the next one, not released yet. */
  readonly deprecatedIn: string;
  /** The release that removes it, `x.y.z`: from 1.0 a major, before it a later minor (docs/guide/versioning.md). */
  readonly removedIn: string;
  /** Where the change is explained: a `docs/` path or an https URL. */
  readonly docs: string;
}

/**
 * Add an entry in the change that deprecates a name, and remove it together with the name. The name itself must stay
 * in the list of accepted settings until then, because an unknown one stops the start. Tests check both.
 */
export const DEPRECATED_CONFIG: readonly DeprecatedConfig[] = Object.freeze([]);

type Version = readonly [number, number, number];

function parseVersion(text: string): Version | undefined {
  const m = /^(\d{1,6})\.(\d{1,6})\.(\d{1,6})(?:-[0-9A-Za-z.-]+)?$/.exec(text);
  return m === null ? undefined : [Number(m[1]), Number(m[2]), Number(m[3])];
}

const compare = (a: Version, b: Version): number => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

/** What is wrong with a registry at `version`; empty when it is sound. An entry whose release has come is a problem. */
export function deprecationProblems(registry: readonly DeprecatedConfig[], version: string): string[] {
  const current = parseVersion(version);
  if (current === undefined) return [`"${version}" is not a version`];
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const entry of registry) {
    const id = `${entry.kind} ${entry.name}`;
    if (seen.has(id)) problems.push(`${id}: listed twice`);
    seen.add(id);
    if (!/^[A-Za-z*][A-Za-z0-9_.*-]*$/.test(entry.name)) problems.push(`${id}: not a name`);
    if (entry.replacement.trim() === '') problems.push(`${id}: no replacement`);
    if (!/^(docs\/|https:\/\/)\S+$/.test(entry.docs))
      problems.push(`${id}: docs must be a docs/ path or an https URL`);
    const from = parseVersion(entry.deprecatedIn);
    const until = parseVersion(entry.removedIn);
    if (from === undefined || until === undefined) {
      problems.push(`${id}: deprecatedIn and removedIn must be x.y.z`);
      continue;
    }
    const laterMajor = until[0] > from[0] && until[1] === 0 && until[2] === 0;
    const laterMinor = until[0] === from[0] && until[1] > from[1] && until[2] === 0;
    if (!laterMajor && !(from[0] === 0 && laterMinor))
      problems.push(
        `${id}: removedIn must be a ${from[0] === 0 ? 'minor or major' : 'major'} after ${entry.deprecatedIn}`,
      );
    if (compare(until, current) <= 0)
      problems.push(`${id}: removedIn ${entry.removedIn} is here; remove the name and this entry`);
  }
  return problems;
}

/** The configuration to look at. Values are tested for presence and never kept. */
export interface ConfigInUse {
  readonly env?: Readonly<Record<string, unknown>>;
  /** The parsed `LB_CONFIG` document. */
  readonly yaml?: unknown;
  readonly argv?: readonly string[];
}

/** An unset or blank variable is not in use: MCP clients leave settings nobody filled in empty. */
const envSet = (env: Readonly<Record<string, unknown>>, name: string): boolean => {
  const value = Object.hasOwn(env, name) ? env[name] : undefined;
  return value !== undefined && value !== null && String(value).trim() !== '';
};

function yamlHas(node: unknown, path: readonly string[]): boolean {
  const [key, ...rest] = path;
  if (key === undefined) return true;
  if (node === null || typeof node !== 'object') return false;
  if (key === '*') return Object.values(node).some((child) => yamlHas(child, rest));
  return Object.hasOwn(node, key) && yamlHas((node as Record<string, unknown>)[key], rest);
}

function flagGiven(argv: readonly string[], name: string): boolean {
  const end = argv.indexOf('--');
  return (end === -1 ? argv : argv.slice(0, end)).some(
    (a) => a === `--${name}` || a.startsWith(`--${name}=`),
  );
}

const LABEL: Readonly<Record<DeprecatedConfigKind, string>> = {
  env: 'The setting',
  yaml: 'The LB_CONFIG key',
  flag: 'The option',
};

/** One line for each deprecated name in use, in registry order. */
export function deprecationWarnings(
  used: ConfigInUse,
  registry: readonly DeprecatedConfig[] = DEPRECATED_CONFIG,
): string[] {
  return registry
    .filter(({ kind, name }) => {
      if (kind === 'env') return used.env !== undefined && envSet(used.env, name);
      if (kind === 'yaml') return yamlHas(used.yaml, name.split('.'));
      return used.argv !== undefined && flagGiven(used.argv, name);
    })
    .map(
      (e) =>
        `${LABEL[e.kind]} ${e.kind === 'flag' ? '--' : ''}${e.name} is deprecated since ${e.deprecatedIn} and will be removed in ${e.removedIn}. Use instead: ${e.replacement}. See ${e.docs}.`,
    );
}
