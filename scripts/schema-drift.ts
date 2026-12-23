// SPDX-License-Identifier: Apache-2.0
// pnpm schema:drift — introspects the live schema(s) and compares them with the committed snapshots in
// scripts/fixtures, reporting what affects our documents apart from the rest (P9-09). Read-only: it uses the live
// suite's settings and fetch, saves nothing and prints only type, field and argument names.
//   LB_LIVE_ENVIRONMENT_ID, LB_LIVE_API_KEY (+ LB_LIVE_ENVIRONMENT, LB_LIVE_*_CODE)   Catalog Service and search
//   LB_LIVE_ADMIN_API_KEY, LB_LIVE_ADMIN_PRIVATE_KEY_FILE or _KEY (+ LB_LIVE_ADMIN_GATEWAY)   also the admin API
// Exit: 0 nothing breaking (or nothing configured), 1 a breaking change, 2 a schema could not be read.
import { appendFileSync, readFileSync } from 'node:fs';
import { liveSettings } from '../live/env.ts';
import { readonlyFetch } from '../live/readonly-fetch.ts';
import {
  AdminTokenCache,
  adminEndpointFor,
  adminHeaders,
  definedDocuments,
  definedMutations,
  ENVIRONMENT_TYPES,
  endpointFor,
  type FetchLike,
  outboundFetch,
  Secret,
  scopeHeaders,
  systemClock,
  type ToolContext,
} from '../packages/core/src/index.ts';
import { INTROSPECTION } from './introspection.ts';
import { compareSchemas, type Document, type Drift } from './schema-compare.ts';
import { USED_WITH } from './schema-documents.ts';
import { loadSchema, type SchemaName, schemaFrom } from './schema-fixtures.ts';

type Env = Readonly<Record<string, string | undefined>>;

interface Target {
  readonly api: SchemaName;
  readonly url: string;
  readonly headers: () => Promise<Record<string, string>>;
}

/** The APIs this environment has credentials for. */
export function targets(env: Env, readKey = (path: string) => readFileSync(path, 'utf8')): Target[] {
  const settings = liveSettings(env);
  if (settings === undefined) return [];
  const out: Target[] = (['catalog-service', 'search'] as const).map((api) => {
    const scope = { ...settings.scope, api };
    return {
      api,
      url: endpointFor(api, scope.environment),
      headers: () => scopeHeaders(scope, 'schema'),
    };
  });
  const key = env['LB_LIVE_ADMIN_API_KEY']?.trim();
  const file = env['LB_LIVE_ADMIN_PRIVATE_KEY_FILE']?.trim();
  const inline = env['LB_LIVE_ADMIN_PRIVATE_KEY']?.trim();
  if (!key && !file && !inline) return out;
  if (!key || (!file && !inline))
    throw new Error(
      'The admin schema needs LB_LIVE_ADMIN_API_KEY and LB_LIVE_ADMIN_PRIVATE_KEY_FILE (or _KEY).',
    );
  const gateway = ENVIRONMENT_TYPES.find((g) => g === (env['LB_LIVE_ADMIN_GATEWAY']?.trim() || 'production'));
  if (gateway === undefined)
    throw new Error(`LB_LIVE_ADMIN_GATEWAY must be one of ${ENVIRONMENT_TYPES.join(', ')}.`);
  const scope = {
    ...settings.scope,
    admin: {
      apiKey: new Secret(key),
      privateKey: new Secret(inline ? inline : readKey(file as string)),
      gateway,
    },
  };
  out.push({
    api: 'search-admin',
    url: adminEndpointFor(gateway),
    // Only the clock of the context is used to sign.
    headers: () =>
      adminHeaders({ clock: systemClock } as ToolContext, scope, 'schema', new AdminTokenCache(1)),
  });
  return out;
}

/** The documents sent to one API; the admin API also gets the mutations. */
export function documentsFor(api: SchemaName): Document[] {
  return [
    ...definedDocuments().filter((d) => USED_WITH[d.name]?.includes(api)),
    ...(api === 'search-admin' ? definedMutations() : []),
  ];
}

const LIMIT = 200;
function section(title: string, lines: readonly string[]): string[] {
  if (lines.length === 0) return [`${title}: none`, ''];
  const shown = lines.slice(0, LIMIT).map((l) => `- ${l.replace(/[^\x20-\x7e]/g, '?').slice(0, 300)}`);
  if (lines.length > LIMIT) shown.push(`- and ${lines.length - LIMIT} more`);
  return [`${title} (${lines.length}):`, ...shown, ''];
}

export function render(api: SchemaName, drift: Drift): string {
  return [
    `### ${api}`,
    '',
    ...section('Breaking for our documents', drift.breaking),
    ...section('Affects what we use, review', drift.review),
    ...section('Other changes', drift.other),
  ].join('\n');
}

export async function runDrift(env: Env, fetchImpl: FetchLike, out: (text: string) => void): Promise<number> {
  let list: Target[];
  try {
    list = targets(env);
  } catch (error) {
    out(error instanceof Error ? error.message : 'invalid settings');
    return 2;
  }
  if (list.length === 0) {
    out('Schema drift: skipped, no sandbox key is configured (LB_LIVE_ENVIRONMENT_ID and LB_LIVE_API_KEY).');
    return 0;
  }
  const fetchRO = readonlyFetch(fetchImpl, { admin: list.some((t) => t.api === 'search-admin') });
  out('## Schema drift\n');
  let breaking = false;
  let unread = false;
  for (const target of list) {
    const snapshot = loadSchema(target.api);
    let status = 'no answer';
    try {
      if (snapshot === undefined) throw new Error('no snapshot');
      const response = await fetchRO(target.url, {
        method: 'POST',
        headers: await target.headers(),
        body: JSON.stringify({ query: INTROSPECTION }),
        redirect: 'manual',
        signal: AbortSignal.timeout(60_000),
      });
      status = `HTTP ${response.status}`;
      const body = (await response.json()) as { data?: unknown };
      if (!response.ok) throw new Error('refused');
      const drift = compareSchemas(snapshot, schemaFrom(body.data), documentsFor(target.api));
      breaking ||= drift.breaking.length > 0;
      out(render(target.api, drift));
    } catch {
      // Never the response or the error text: either could name the data space.
      unread = true;
      out(`### ${target.api}\n\nThe live schema could not be read and compared (${status}).\n`);
    }
  }
  return breaking ? 1 : unread ? 2 : 0;
}

if (import.meta.main) {
  const summary = process.env['GITHUB_STEP_SUMMARY'];
  process.exitCode = await runDrift(process.env, outboundFetch, (text) => {
    console.log(text);
    if (summary) appendFileSync(summary, `${text}\n`);
  });
}
