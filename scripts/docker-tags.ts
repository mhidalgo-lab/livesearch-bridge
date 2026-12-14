// SPDX-License-Identifier: Apache-2.0
// Image tags for a release. `X.Y.Z` always; `X.Y` only when no higher patch of that minor is released; `latest` only
// when no higher stable version is released, so neither moves backwards when an older line gets a patch.
// Prereleases get their exact tag only.
//   node scripts/docker-tags.ts <version> < released-versions   (one per line; a leading "v" is ignored)
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const STABLE = /^([0-9]+)\.([0-9]+)\.([0-9]+)$/;
const VERSION = /^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$/;

function parts(v: string): [number, number, number] {
  const m = STABLE.exec(v);
  return [Number(m?.[1]), Number(m?.[2]), Number(m?.[3])];
}

function compare(a: string, b: string): number {
  const [pa, pb] = [parts(a), parts(b)];
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return (pa[i] as number) - (pb[i] as number);
  return 0;
}

export function dockerTags(version: string, released: readonly string[]): string[] {
  if (!VERSION.test(version)) throw new Error(`not a version: ${version}`);
  if (!STABLE.test(version)) return [version];
  const stable = released
    .map((v) => v.trim().replace(/^v/, ''))
    .filter((v) => STABLE.test(v) && v !== version);
  const [major, minor] = parts(version);
  const tags = [version];
  const sameMinor = stable.filter((v) => parts(v)[0] === major && parts(v)[1] === minor);
  if (sameMinor.every((v) => compare(v, version) < 0)) tags.push(`${major}.${minor}`);
  if (stable.every((v) => compare(v, version) < 0)) tags.push('latest');
  return tags;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const version = process.argv[2];
  if (!version) {
    console.error('Usage: docker-tags.ts <version> < released-versions');
    process.exit(2);
  }
  console.log(dockerTags(version, readFileSync(0, 'utf8').split('\n')).join('\n'));
}
