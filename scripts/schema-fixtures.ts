// SPDX-License-Identifier: Apache-2.0
// Loads the introspection snapshots in scripts/fixtures (pnpm schema:snapshot) as graphql-js schemas. Snapshots taken
// before the snapshot query asked for `interfaces` and `directives` are completed from each interface's
// `possibleTypes`, which carries the same information.
import { existsSync, readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { buildClientSchema, type GraphQLSchema, type IntrospectionQuery } from 'graphql';

/** `search-admin`: the Live Search admin API (ADR-0020); its snapshot needs the admin key pair, so it may be absent. */
export type SchemaName = 'catalog-service' | 'search' | 'search-admin';

export function fixturePath(name: SchemaName): URL {
  return new URL(`fixtures/${name}-schema.json.gz`, import.meta.url);
}

interface RawType {
  kind: string;
  name: string;
  interfaces?: Array<{ kind: string; name: string }> | null;
  possibleTypes?: Array<{ kind: string; name: string }> | null;
}

export function loadSchema(name: SchemaName): GraphQLSchema | undefined {
  const path = fixturePath(name);
  if (!existsSync(path)) return undefined;
  return schemaFrom(JSON.parse(gunzipSync(readFileSync(path)).toString('utf8')));
}

/** An introspection answer (`data` of the response), from a snapshot or from a live service, as a schema. */
export function schemaFrom(introspection: unknown): GraphQLSchema {
  const data = introspection as {
    __schema: {
      types: RawType[];
      directives?: unknown[];
      mutationType?: unknown;
      subscriptionType?: unknown;
    };
  };
  const schema = data.__schema;
  schema.directives ??= [];
  schema.mutationType ??= null;
  schema.subscriptionType ??= null;
  const byName = new Map(schema.types.map((t) => [t.name, t]));
  for (const t of schema.types) {
    if ((t.kind === 'OBJECT' || t.kind === 'INTERFACE') && t.interfaces == null) t.interfaces = [];
  }
  for (const t of schema.types) {
    if (t.kind !== 'INTERFACE') continue;
    for (const p of t.possibleTypes ?? []) {
      const impl = byName.get(p.name);
      if (impl?.interfaces && !impl.interfaces.some((i) => i.name === t.name)) {
        impl.interfaces.push({ kind: 'INTERFACE', name: t.name });
      }
    }
  }
  return buildClientSchema(data as unknown as IntrospectionQuery);
}
