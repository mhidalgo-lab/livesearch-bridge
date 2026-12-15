// SPDX-License-Identifier: Apache-2.0
// Image tags for a release. `X.Y.Z` always; `X.Y` only when no higher patch of that minor is released; `latest` only
// when no higher stable version is released, so neither moves backwards when an older line gets a patch.
// Prereleases get their exact tag only.
// The released versions are the ones published on npm, so a tag that was never released never ranks:
//   npm view livesearch-bridge versions --json | node scripts/docker-tags.ts <version>
// The input is that JSON (an array, or a single string when only one version exists) or one version per line; a
// leading "v" is ignored.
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

/** Versions from `npm view ... versions --json` output (array or single string) or plain lines. */
export function parseReleased(input: string): string[] {
  const text = input.trim();
  if (text.startsWith('[') || text.startsWith('"')) {
    const parsed: unknown = JSON.parse(text);
    const list = Array.isArray(parsed) ? parsed : [parsed];
    return list.filter((v): v is string => typeof v === 'string');
  }
  return text.split('\n');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const version = process.argv[2];
  if (!version) {
    console.error('Usage: docker-tags.ts <version> < npm-versions-json');
    process.exit(2);
  }
  console.log(dockerTags(version, parseReleased(readFileSync(0, 'utf8'))).join('\n'));
}
