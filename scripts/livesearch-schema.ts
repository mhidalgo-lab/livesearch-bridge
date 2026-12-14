// SPDX-License-Identifier: Apache-2.0
// pnpm schema:snapshot — saves the Catalog Service and search GraphQL schemas (introspection, if the service allows it:
// spike question 1) to scripts/fixtures/<api>-schema.json.gz, for a contract test that validates every document.
// Uses the live suite's LB_LIVE_* settings and its read-only fetch. A schema is public API shape, never store data.
import { writeFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { liveSettings } from '../live/env.ts';
import { readonlyFetch } from '../live/readonly-fetch.ts';
import { endpointFor, type FixedApiKind, scopeHeaders } from '../packages/core/src/index.ts';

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

const settings = liveSettings();
if (!settings) {
  console.error('Set LB_LIVE_ENVIRONMENT_ID and LB_LIVE_API_KEY.');
  process.exit(2);
}
const fetchRO = readonlyFetch();
let saved = 0;
for (const api of ['catalog-service', 'search'] as FixedApiKind[]) {
  const scope = { ...settings.scope, api };
  const res = await fetchRO(endpointFor(api, scope.environment), {
    method: 'POST',
    headers: await scopeHeaders(scope, 'schema'),
    body: JSON.stringify({ query: INTROSPECTION }),
    redirect: 'manual',
  });
  const body = (await res.json().catch(() => ({}))) as {
    data?: { __schema?: { types?: Array<{ name: string }> } };
    errors?: unknown[];
  };
  const types = body.data?.__schema?.types;
  if (!res.ok || !types) {
    console.log(
      `${api}: introspection not available (HTTP ${res.status}${body.errors ? ', GraphQL errors' : ''})`,
    );
    continue;
  }
  types.sort((a, b) => a.name.localeCompare(b.name));
  const target = new URL(`fixtures/${api}-schema.json.gz`, import.meta.url);
  writeFileSync(target, gzipSync(`${JSON.stringify(body.data, null, 1)}\n`, { level: 9 }));
  console.log(`${api}: ${types.length} types saved to scripts/fixtures/${api}-schema.json.gz`);
  saved++;
}
if (saved === 0) process.exitCode = 1;
