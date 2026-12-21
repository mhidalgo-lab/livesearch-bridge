// SPDX-License-Identifier: Apache-2.0
// P0-04 step 2, online and read-only: does the admin GraphQL answer, with which credential, and what does it serve?
//   LB_SPIKE_ADMIN_ENDPOINT=https://….adobe.io/…/graphql \
//   LB_SPIKE_ADMIN_ENVIRONMENT_ID=… LB_SPIKE_ADMIN_API_KEY=… LB_SPIKE_ADMIN_PRIVATE_KEY_FILE=path/to/key.pem \
//   node spikes/livesearch-admin/probe.ts [--queries spikes/livesearch-admin/queries.local.graphql]
// Credentials come from the environment and a key file only, never from arguments. Every request goes through
// adminReadonlyFetch: POST, the one endpoint, read-only GraphQL. Mutations found by introspection are listed by name
// and never sent. The output is behaviour: status codes, scrubbed error messages, field and type names, counts.
// The report goes to stdout only (redirect it: `… probe.ts > spikes/livesearch-admin/results.local.md`, gitignored);
// copy what answers a question into RESULTS.md.
import { closeSync, fstatSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import {
  adminReadonlyFetch,
  checkEndpoint,
  scrub,
  shapeOf,
  signGatewayJwt,
  summarizeSchema,
} from './guard.ts';

const env = (name: string): string | undefined => process.env[name]?.trim() || undefined;
const endpointText = env('LB_SPIKE_ADMIN_ENDPOINT');
const environmentId = env('LB_SPIKE_ADMIN_ENVIRONMENT_ID');
const apiKey = env('LB_SPIKE_ADMIN_API_KEY');
const keyFile = env('LB_SPIKE_ADMIN_PRIVATE_KEY_FILE');
if (endpointText === undefined || environmentId === undefined || apiKey === undefined) {
  console.error(
    'Set LB_SPIKE_ADMIN_ENDPOINT, LB_SPIKE_ADMIN_ENVIRONMENT_ID and LB_SPIKE_ADMIN_API_KEY (and LB_SPIKE_ADMIN_PRIVATE_KEY_FILE for the signed tries). Run discover.ts first.',
  );
  process.exit(2);
}
const endpoint = checkEndpoint(endpointText);

let privateKey: string | undefined;
if (keyFile !== undefined) {
  // One open: the mode check and the read are of the same file.
  const fd = openSync(keyFile, 'r');
  try {
    if ((fstatSync(fd).mode & 0o077) !== 0)
      console.error('Warning: the private key file is readable by group or others; chmod 600 it.');
    privateKey = readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
}

interface Recipe {
  readonly apiKeyHeader: string;
  readonly environmentHeader: string;
  readonly signatureHeader: string;
  readonly signaturePrefix?: string;
  readonly jwtHeader?: Record<string, unknown>;
  readonly claims: Record<string, unknown>;
  readonly extraHeaders?: Record<string, string>;
}
const recipe = JSON.parse(
  readFileSync(new URL(env('LB_SPIKE_ADMIN_RECIPE') ?? './recipe.local.json', import.meta.url), 'utf8'),
) as Recipe;
for (const field of ['apiKeyHeader', 'environmentHeader'] as const)
  if (!recipe[field] || recipe[field] === '?') throw new Error(`recipe.local.json: fill ${field}.`);

const secrets = [apiKey, environmentId, ...(privateKey ? [privateKey] : [])];
const post = adminReadonlyFetch(endpoint);
const report: string[] = [
  `# Admin spike run, ${new Date().toISOString().slice(0, 10)}`,
  '',
  `Endpoint host: ${endpoint.hostname} (path recorded as ${endpoint.pathname.replace(/[0-9a-f-]{16,}/gi, '<id>')})`,
  '',
];
const say = (title: string, text: string) => {
  report.push(`## ${title}`, '', text, '');
};

type Auth = 'none' | 'key' | 'signed';
async function headersFor(auth: Auth): Promise<Record<string, string>> {
  const h: Record<string, string> = { 'content-type': 'application/json', ...(recipe.extraHeaders ?? {}) };
  if (auth === 'none') return h;
  h[recipe.apiKeyHeader] = apiKey as string;
  h[recipe.environmentHeader] = environmentId as string;
  if (auth === 'signed') {
    if (privateKey === undefined || !recipe.signatureHeader || recipe.signatureHeader === '?')
      throw new Error('signed: needs LB_SPIKE_ADMIN_PRIVATE_KEY_FILE and recipe.signatureHeader');
    const jwt = await signGatewayJwt(
      privateKey,
      recipe.claims,
      Math.floor(Date.now() / 1000),
      recipe.jwtHeader ?? {},
    );
    h[recipe.signatureHeader] = `${recipe.signaturePrefix ?? ''}${jwt}`;
  }
  return h;
}

interface Answer {
  readonly status: number;
  readonly headerNames: string[];
  readonly data: unknown;
  readonly errors: string;
}
async function ask(auth: Auth, query: string, variables: Record<string, unknown> = {}): Promise<Answer> {
  const res = await post(endpoint.href, {
    method: 'POST',
    headers: await headersFor(auth),
    body: JSON.stringify({ query, variables }),
    signal: AbortSignal.timeout(20_000),
  });
  const headerNames = [...res.headers.keys()].sort();
  let body: { data?: unknown; errors?: Array<{ message?: string; extensions?: { code?: string } }> } = {};
  try {
    body = (await res.json()) as typeof body;
  } catch {
    // not JSON
  }
  const errors =
    (body.errors ?? [])
      .map((e) => `${e.extensions?.code ? `[${e.extensions.code}] ` : ''}${scrub(e.message ?? '?', secrets)}`)
      .join(' | ') || 'none';
  return { status: res.status, headerNames, data: body.data, errors };
}

// 1. Which credential does the endpoint want?
const tries: Auth[] =
  privateKey !== undefined && recipe.signatureHeader !== '?' ? ['none', 'key', 'signed'] : ['none', 'key'];
let best: Auth | undefined;
for (const auth of tries) {
  try {
    const a = await ask(auth, 'query Spike { __typename }');
    say(`1. Auth "${auth}"`, `HTTP ${a.status}; data: ${a.data ? 'yes' : 'no'}; errors: ${a.errors}`);
    if (a.status === 200 && a.data) best ??= auth;
  } catch (error) {
    say(`1. Auth "${auth}"`, `not sent: ${scrub(error instanceof Error ? error.message : 'error', secrets)}`);
  }
}

// 2. Response headers (names only): rate limits, request ids, caching.
if (best !== undefined) {
  const a = await ask(best, 'query Spike { __typename }');
  say('2. Response header names', a.headerNames.join(', '));
}

// 3. Introspection: what the admin GraphQL serves.
if (best !== undefined) {
  const a = await ask(
    best,
    'query Spike { __schema { queryType { name } mutationType { name } types { name kind fields { name } } } }',
  );
  const summary = summarizeSchema((a.data as { __schema?: unknown } | undefined)?.__schema);
  if (summary === undefined) say('3. Introspection', `HTTP ${a.status}; not available; errors: ${a.errors}`);
  else
    say(
      '3. Introspection',
      [
        `HTTP ${a.status}; ${summary.typeCount} types`,
        `Query fields (${summary.queryFields.length}): ${summary.queryFields.join(', ')}`,
        `Mutation fields (${summary.mutationFields.length}, never called): ${summary.mutationFields.join(', ')}`,
        `Types that look like the admin surface: ${summary.interestingTypes.join(', ')}`,
      ].join('\n'),
    );
}

// 3b. Optional: `--schema` saves the full introspection (Adobe's types, fields and arguments; no store data) as the
// contract-test fixture scripts/fixtures/search-admin-schema.json.gz. Review it before committing.
const INTROSPECTION = `query LbIntrospection {
  __schema {
    queryType { name }
    mutationType { name }
    subscriptionType { name }
    directives { name locations args { name type { ...T } } }
    types {
      kind name
      interfaces { ...T }
      fields(includeDeprecated: true) { name args { name type { ...T } } type { ...T } }
      inputFields { name type { ...T } }
      enumValues(includeDeprecated: true) { name }
      possibleTypes { name }
    }
  }
}
fragment T on __Type { kind name ofType { kind name ofType { kind name ofType { kind name ofType { kind name } } } } }`;
if (best !== undefined && process.argv.includes('--schema')) {
  const a = await ask(best, INTROSPECTION);
  const schema = (a.data as { __schema?: { types?: Array<{ name: string }> } } | undefined)?.__schema;
  if (schema?.types === undefined) say('3b. Schema', `HTTP ${a.status}; not saved; errors: ${a.errors}`);
  else {
    schema.types.sort((x, y) => x.name.localeCompare(y.name));
    const target = new URL('../../scripts/fixtures/search-admin-schema.json.gz', import.meta.url);
    writeFileSync(target, gzipSync(`${JSON.stringify(a.data, null, 1)}\n`, { level: 9 }));
    say('3b. Schema', `${schema.types.length} types saved to scripts/fixtures/search-admin-schema.json.gz`);
  }
}

// 4. Optional: read queries the person wrote from the introspection (one per operation in the file). Shapes only.
const qi = process.argv.indexOf('--queries');
if (best !== undefined && qi > 0 && process.argv[qi + 1]) {
  const text = readFileSync(process.argv[qi + 1] as string, 'utf8');
  const docs = text.split(/\n(?=query\s)/).filter((d) => d.trim() !== '');
  for (const doc of docs) {
    const name = /query\s+(\w+)/.exec(doc)?.[1] ?? '(anonymous)';
    try {
      const a = await ask(best, doc);
      say(`4. ${name}`, `HTTP ${a.status}; shape: ${JSON.stringify(shapeOf(a.data))}; errors: ${a.errors}`);
    } catch (error) {
      say(`4. ${name}`, `refused before sending: ${error instanceof Error ? error.message : 'error'}`);
    }
  }
}

if (best === undefined)
  say('Result', 'No credential got an answer with data. Check the recipe against discovery.local.json.');
// The whole report on stdout, once; notes for the person on stderr.
console.log(report.join('\n'));
console.error('Copy the answers into RESULTS.md: behaviour only.');
