// SPDX-License-Identifier: Apache-2.0
// What the published package ships, and what changed since a release (docs/dev/releasing.md). Renovate's pull requests
// carry no changeset, so without this a runtime dependency or base image update would wait on `main` until someone
// wrote one by hand. Pure: the caller supplies file contents (from the checkout, or from a release tag).

/**
 * The workspace packages tsdown bundles into the CLI (`apps/cli/tsdown.config.ts`, kept in step by a test). Their
 * third-party dependencies are bundled too, so an update to one of them changes the published package.
 */
export const BUNDLED_PACKAGES: readonly string[] = [
  'core',
  'storage',
  'storage-sqlite',
  'auth',
  'admin-ui',
  'http-app',
];

/** The files that decide what ships: the CLI manifest, the bundled packages' manifests and the Dockerfile. */
export const SHIPPED_FILES: readonly string[] = [
  'apps/cli/package.json',
  ...BUNDLED_PACKAGES.map((name) => `packages/${name}/package.json`),
  'docker/Dockerfile',
];

export interface ShippedDependency {
  readonly version: string;
  /** Bundled into the CLI's `dist` rather than installed as a dependency of the package. */
  readonly bundled: boolean;
}

export interface Shipped {
  readonly dependencies: ReadonlyMap<string, ShippedDependency>;
  /** The runtime base image of the container (the last `FROM`), or undefined when the Dockerfile has none. */
  readonly image: string | undefined;
}

type Read = (path: string) => string | undefined;

function dependenciesOf(manifest: string | undefined): Record<string, string> {
  if (manifest === undefined) return {};
  const parsed = JSON.parse(manifest) as { dependencies?: Record<string, string> };
  const out: Record<string, string> = {};
  for (const [name, version] of Object.entries(parsed.dependencies ?? {})) {
    // Workspace packages are our own code, bundled from source: a change there carries its own changeset.
    if (!version.startsWith('workspace:')) out[name] = version;
  }
  return out;
}

/** The runtime base image: the image of the last `FROM` line, without its `AS` name. */
export function runtimeImage(dockerfile: string | undefined): string | undefined {
  if (dockerfile === undefined) return undefined;
  const froms = [...dockerfile.matchAll(/^\s*FROM\s+(?:--\S+\s+)*(\S+)/gim)].map((m) => m[1] as string);
  return froms[froms.length - 1];
}

export function shipped(read: Read): Shipped {
  const dependencies = new Map<string, ShippedDependency>();
  for (const [name, version] of Object.entries(dependenciesOf(read('apps/cli/package.json'))))
    dependencies.set(name, { version, bundled: false });
  for (const pkg of BUNDLED_PACKAGES) {
    for (const [name, version] of Object.entries(dependenciesOf(read(`packages/${pkg}/package.json`)))) {
      // A dependency the CLI declares itself is installed, not bundled; its version is the CLI's.
      if (!dependencies.has(name)) dependencies.set(name, { version, bundled: true });
    }
  }
  return { dependencies, image: runtimeImage(read('docker/Dockerfile')) };
}

/** `name:tag@sha256:abcdef…` shortened for a changelog line: the image, and the first 12 hex digits of its digest. */
function describeImage(image: string): string {
  const [ref, digest] = image.split('@');
  const short = digest?.startsWith('sha256:') ? ` (\`sha256:${digest.slice(7, 19)}\`)` : '';
  return `\`${ref}\`${short}`;
}

/** One changelog line per change, sorted by package name; the image last. Empty when nothing that ships changed. */
export function shippedChanges(before: Shipped, after: Shipped): string[] {
  const lines: string[] = [];
  const names = [...new Set([...before.dependencies.keys(), ...after.dependencies.keys()])].sort();
  for (const name of names) {
    const was = before.dependencies.get(name);
    const now = after.dependencies.get(name);
    const tag = (d: ShippedDependency): string => (d.bundled ? ' (bundled)' : '');
    if (was === undefined && now !== undefined) lines.push(`\`${name}\` ${now.version} added${tag(now)}`);
    else if (was !== undefined && now === undefined) lines.push(`\`${name}\` ${was.version} removed`);
    else if (was !== undefined && now !== undefined && was.version !== now.version)
      lines.push(`\`${name}\` ${was.version} → ${now.version}${tag(now)}`);
  }
  if (before.image !== after.image && after.image !== undefined) {
    lines.push(
      before.image === undefined
        ? `Docker image: built on ${describeImage(after.image)}`
        : `Docker image: built on ${describeImage(after.image)}, was ${describeImage(before.image)}`,
    );
  }
  return lines;
}

/** The changeset the version job writes: a patch of the published package that lists the changes. */
export function dependencyChangeset(packageName: string, lines: readonly string[]): string {
  return [
    '---',
    `'${packageName}': patch`,
    '---',
    '',
    'Dependency updates:',
    '',
    ...lines.map((line) => `- ${line}`),
    '',
  ].join('\n');
}
