// SPDX-License-Identifier: Apache-2.0
// P0-04 step 1, offline: how does an Adobe Commerce install reach the Commerce Services admin surface?
//   node spikes/livesearch-admin/discover.ts <path to an Adobe Commerce install's vendor/ directory>
// Reads the Services Connector, SaaS and Live Search modules of that install, and writes NAMES only to
// spikes/livesearch-admin/discovery.local.json (gitignored): the API hosts, the header names the modules send, the
// JWT claim names, and the GraphQL operations and root fields the admin screens use. It copies no code, no
// configuration value and no key. If no recipe exists yet, it also writes recipe.local.json for probe.ts.
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
// (existsSync is used for the vendor check only; the recipe is created exclusively, never checked then written.)
import { join, relative } from 'node:path';

const vendor = process.argv[2];
if (vendor === undefined || !existsSync(join(vendor, 'magento'))) {
  console.error(
    'Usage: node spikes/livesearch-admin/discover.ts <install>/vendor   (it must contain magento/)',
  );
  process.exit(2);
}

/** The modules that talk to Commerce Services: the connector, the SaaS export, Live Search and its admin. */
const MODULE_RE =
  /^(module-services-connector|services-connector|services-id|module-services-id|module-saas[\w-]*|saas-[\w-]+|module-data-services[\w-]*|module-live-search[\w-]*|live-search[\w-]*|module-catalog-sync-admin|module-commerce-data-export[\w-]*)$/;
const EXTENSIONS = /\.(php|js|mjs|json|xml|graphqls|graphql|phtml|html)$/;
const MAX_FILE_BYTES = 2_000_000;

const modules = readdirSync(join(vendor, 'magento')).filter((name) => MODULE_RE.test(name));
if (modules.length === 0) {
  console.error('No Services Connector, SaaS or Live Search module under vendor/magento.');
  process.exit(1);
}

function* files(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'Test' || name === 'test' || name === 'tests') continue;
    const path = join(dir, name);
    const st = statSync(path);
    if (st.isDirectory()) yield* files(path);
    else if (EXTENSIONS.test(name) && st.size <= MAX_FILE_BYTES) yield path;
  }
}

const hosts = new Map<string, Set<string>>();
const headers = new Map<string, Set<string>>();
const claimFiles = new Map<string, Set<string>>();
const jwtFiles = new Set<string>();
const operations = new Map<string, { kind: string; roots: Set<string>; files: Set<string> }>();
const graphqlPaths = new Set<string>();

const add = (map: Map<string, Set<string>>, key: string, file: string) => {
  const set = map.get(key) ?? new Set<string>();
  set.add(file);
  map.set(key, set);
};

for (const module of modules) {
  for (const path of files(join(vendor, 'magento', module))) {
    const file = relative(vendor, path);
    const text = readFileSync(path, 'utf8');
    for (const m of text.matchAll(
      /https?:\/\/([a-z0-9.-]+\.(?:adobe\.io|adobe\.com|adobeioruntime\.net))(\/[\w\-/.{}]*)?/gi,
    )) {
      add(hosts, (m[1] as string).toLowerCase(), file);
      if (m[2]?.toLowerCase().includes('graphql'))
        graphqlPaths.add(`${(m[1] as string).toLowerCase()}${m[2]}`);
    }
    for (const m of text.matchAll(/['"`]((?:x|magento)-[a-z0-9-]{2,40}|authorization)['"`]/gi))
      add(headers, (m[1] as string).toLowerCase(), file);
    if (/\bJWT\b|RS256|openssl_sign|Firebase\\JWT|Lcobucci|jsonwebtoken|jose/i.test(text)) {
      jwtFiles.add(file);
      // Array keys near the signing code: candidate claim names (names only, never values).
      for (const m of text.matchAll(/['"]([a-z_]{2,24})['"]\s*(?:=>|:)/gi))
        add(claimFiles, m[1] as string, file);
    }
    for (const m of text.matchAll(
      /\b(query|mutation)\s+([A-Za-z_]\w*)\s*(?:\([^)]*\))?\s*\{\s*([A-Za-z_]\w*)/g,
    )) {
      const key = `${m[1]} ${m[2]}`;
      const op = operations.get(key) ?? { kind: m[1] as string, roots: new Set(), files: new Set() };
      op.roots.add(m[3] as string);
      op.files.add(file);
      operations.set(key, op);
    }
  }
}

const list = (map: Map<string, Set<string>>) =>
  Object.fromEntries([...map].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, [...v].sort()]));
const STANDARD_CLAIMS = ['iss', 'sub', 'aud', 'exp', 'iat', 'nbf', 'jti'];
const discovery = {
  modules: modules.sort(),
  hosts: list(hosts),
  graphqlPaths: [...graphqlPaths].sort(),
  headerNames: list(headers),
  jwtFiles: [...jwtFiles].sort(),
  claimNameCandidates: Object.fromEntries(
    [...claimFiles]
      .filter(([name]) => STANDARD_CLAIMS.includes(name) || /^[a-z]+(_[a-z]+)*$/.test(name))
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => [k, [...v].sort()]),
  ),
  operations: Object.fromEntries(
    [...operations]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => [k, { roots: [...v.roots].sort(), files: [...v.files].sort() }]),
  ),
};

const here = new URL('./', import.meta.url);
writeFileSync(new URL('discovery.local.json', here), `${JSON.stringify(discovery, null, 2)}\n`);
console.log(`Modules read: ${discovery.modules.join(', ')}`);
console.log(`Adobe hosts: ${Object.keys(discovery.hosts).join(', ') || 'none found'}`);
console.log(`GraphQL paths: ${discovery.graphqlPaths.join(', ') || 'none found'}`);
console.log(`Header names: ${Object.keys(discovery.headerNames).join(', ') || 'none found'}`);
console.log(`Files with JWT signing: ${discovery.jwtFiles.length}`);
const ops = Object.keys(discovery.operations);
console.log(
  `GraphQL operations: ${ops.filter((o) => o.startsWith('query')).length} queries, ${ops.filter((o) => o.startsWith('mutation')).length} mutations (names in discovery.local.json)`,
);

const recipePath = new URL('recipe.local.json', here);
{
  const recipe = {
    $comment:
      'Fill from discovery.local.json and the signing code it points to. Values here are names and claim templates, never keys: the key comes from LB_SPIKE_ADMIN_PRIVATE_KEY_FILE.',
    apiKeyHeader: discovery.headerNames['x-api-key'] ? 'x-api-key' : '?',
    environmentHeader: discovery.headerNames['magento-environment-id'] ? 'magento-environment-id' : '?',
    signatureHeader: '?',
    signaturePrefix: '',
    jwtHeader: {},
    claims: { iat: '{{now}}', exp: '{{now+300}}' },
    extraHeaders: {},
  };
  try {
    // 'wx': create only, so an existing (completed) recipe is never overwritten and nothing is checked first.
    writeFileSync(recipePath, `${JSON.stringify(recipe, null, 2)}\n`, { flag: 'wx' });
    console.log('Wrote recipe.local.json: complete it before running probe.ts.');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    console.log('Kept the existing recipe.local.json.');
  }
}
console.log('Wrote discovery.local.json (gitignored). Record behaviour only in RESULTS.md.');
