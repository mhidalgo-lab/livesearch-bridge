// SPDX-License-Identifier: Apache-2.0
// The public surface of this build (ADR-0027), read from the code that serves it, and the comparison of two surfaces.
// What a tool returns is observed: every tool is called against the fake Live Search and its fields are recorded.
import {
  CORE_TOOLS,
  DEFAULT_GROUPS,
  ERROR_META_KEY,
  ErrorCode,
  inputJsonSchema,
  type MonitorHost,
  type MonitorInfo,
  PROMPT_MANIFEST,
  RESULT_META_KEY,
  TOOL_GROUPS,
} from '@livesearch-bridge/core';
import { AdminCode, adminOpenApi, PASS_THROUGH_HEADERS } from '@livesearch-bridge/http-app';
import { z } from 'zod';
import {
  FakeLiveSearch,
  testAdminScope,
  testOptimizerScope,
  testWriteHost,
} from '../../../../packages/core/test/harness/index.ts';
import { type CallResult, type Connected, connect } from '../../../../packages/core/test/helpers.ts';
import { WORKER_ENV_KEYS } from '../../../worker/src/config.ts';
import { ALWAYS } from '../../src/admin/args.ts';
import { COMMANDS } from '../../src/admin/commands.ts';
import { INIT_FLAGS, ROTATE_KEYS_FLAGS } from '../../src/admin/index.ts';
import { EXPORT_FLAGS, IMPORT_FLAGS } from '../../src/admin/transfer.ts';
import { ADMIN_KEYS, ENV_KEYS, FILE_KEYS, SCOPE_KEYS } from '../../src/config.ts';
import { REMOTE_EXIT, REMOTE_TOKEN_ENV } from '../../src/doctor-remote.ts';
import { COMMAND_NAMES } from '../../src/main.ts';
import { SERVE_ENV_KEYS } from '../../src/serve-config.ts';
import { CLIENTS } from '../../src/snippets.ts';
import { inputBreaks, type Json, outputBreaks, same, stripText } from './compare.ts';

/** Field path to the types seen there. */
export type Observed = Readonly<Record<string, readonly string[]>>;

interface Operation {
  readonly parameters: Readonly<
    Record<string, { readonly in: string; readonly required: boolean; readonly schema: Json }>
  >;
  readonly request: Json;
  readonly requestRequired: boolean;
  /** Success answers by status. */
  readonly responses: Readonly<Record<string, Json>>;
}

export interface Contract {
  readonly tools: Readonly<
    Record<string, { readonly group: string; readonly kind: string; readonly input: Json }>
  >;
  /** `structuredContent` of each tool. */
  readonly toolOutput: Readonly<Record<string, Observed>>;
  /** `_meta` of a result and of an error. */
  readonly meta: Observed;
  readonly prompts: Readonly<Record<string, Json>>;
  readonly adminApi: Readonly<Record<string, Operation>>;
  readonly adminApiError: Json;
  /** Exit codes of `doctor --remote`. */
  readonly remoteExitCodes: Readonly<Record<string, number>>;
  /** Groups served without configuration. */
  readonly defaultGroups: readonly string[];
  /** Everything that is a set of names: entries may be added, not removed. */
  readonly names: Readonly<Record<string, readonly string[]>>;
}

const sorted = (list: Iterable<string>): string[] => [...new Set(list)].sort();

// ---- What tools return ---------------------------------------------------------------------------------------------

type Calls = ReadonlyArray<readonly [tool: string, args: Record<string, unknown>]>;

const READS: Calls = [
  ['whoami', {}],
  ['list_search_attributes', {}],
  ['search_products', { phrase: 'tent', include_facets: true }],
  ['search_products', { phrase: '', limit: 1 }],
  ['get_facets', {}],
  ['get_product', { sku: 'TENT-2P' }],
  ['get_product', { sku: 'JKT-RAIN' }],
  ['get_product', { sku: 'NO-SUCH-SKU' }],
  ['get_product', { sku: 'TENT-2P', customer_groups: ['0', '2'] }],
  ['get_product_variants', { sku: 'JKT-RAIN' }],
  ['get_product_variants', { sku: 'JKT-RAIN', option_ids: ['opt-size-m'], refine: true }],
  ['diagnose_product_visibility', { sku: 'TENT-2P', phrase: 'tent' }],
  ['compare_search_scopes', { phrase: 'tent', compare: [{}, { scope: 'wholesale' }] }],
  ['compare_search_scopes', { phrase: 'tent', customer_groups: ['0', '2'] }],
  ['list_categories', {}],
  ['list_categories', { limit: 1 }],
  ['get_search_suggestions', { phrase: 'ten' }],
  ['diagnose_facet', { attribute: 'material', value: 'Nylon', sku: 'TENT-2P', category_path: 'Tents' }],
  ['scan_listing_quality', { phrase: 'tent' }],
  [
    'check_search_queries',
    { queries: [{ phrase: 'tent', expect_skus: ['TENT-2P'], max_rank: 5 }, { phrase: 'zzzz' }] },
  ],
];
const OPTIMIZER_READS: Calls = [
  ['whoami', {}],
  ['search_products', { phrase: 'tent', include_facets: true }],
  ['get_product', { sku: 'TENT-2P' }],
];
const ADMIN_READS: Calls = [
  ['whoami', {}],
  ['list_synonyms', {}],
  ['get_search_performance', {}],
  ['list_merchandising_rules', { kind: 'all' }],
  ['get_merchandising_rule', { id: 'rule-1' }],
  ['explain_query_rules', { phrase: 'lamp', skus: ['TENT-2P'] }],
  ['get_facet_config', {}],
  ['diagnose_product_visibility', { sku: 'TENT-2P', phrase: 'tent' }],
  ['diagnose_facet', { attribute: 'color' }],
];
const HIDE = [{ type: 'hide', sku: 'TENT-2P' }];
const WRITES: Calls = [
  ['create_synonym_group', { type: 'equivalent', terms: ['lantern', 'lamp'] }],
  ['update_synonym_group', { id: 'syn-1', add_terms: ['yurt'] }],
  ['delete_synonym_group', { id: 'syn-2' }],
  [
    'create_search_rule',
    { name: 'Contract', conditions: [{ type: 'contains', value: 'lamp' }], actions: HIDE },
  ],
  ['update_search_rule', { id: 'rule-1', name: 'Renamed' }],
  ['set_search_rule_status', { id: 'rule-1', status: 'inactive' }],
  ['set_category_rule', { category_path: 'camping', actions: HIDE }],
];

const MONITOR: MonitorInfo = {
  id: 'mon-1',
  name: 'daily',
  scope: 'default',
  interval: '1h',
  enabled: true,
  pausedReason: null,
  lastStatus: 'regressed',
  lastRunAt: 1,
  nextRunAt: 2,
  missedRuns: 0,
  queries: [{ phrase: 'tent', categoryPath: 'camping', expectSkus: ['TENT-2P'], maxRank: 3 }],
  regressions: [{ query: 0, rule: 'expected_sku', sku: 'TENT-2P' }],
};
const PAUSED: MonitorInfo = { ...MONITOR, id: 'mon-2', enabled: false, pausedReason: 'LB_UPSTREAM_AUTH' };
const MONITORS: MonitorHost = {
  list: async () => [MONITOR, PAUSED],
  history: async () => ({
    monitor: PAUSED,
    runs: [
      {
        at: 1,
        status: 'regressed',
        errorCode: null,
        requests: 1,
        currentQueries: true,
        queries: [{ query: 0, status: 'fail', total: 1, ranks: [1] }],
        transitions: [{ query: 0, rule: 'expected_sku', sku: 'TENT-2P', state: 'regressed' }],
      },
      {
        at: 2,
        status: 'error',
        errorCode: 'LB_UPSTREAM_AUTH',
        requests: 1,
        currentQueries: true,
        queries: [],
        transitions: [],
      },
    ],
  }),
};

/** Per recording, the fields seen so far in the objects at each path. */
const shapes = new WeakMap<Map<string, Set<string>>, Map<string, Set<string>>>();

function record(into: Map<string, Set<string>>, value: unknown, path: string): void {
  const type = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
  if (path !== '') {
    const seen = into.get(path) ?? new Set<string>();
    seen.add(type);
    into.set(path, seen);
  }
  if (Array.isArray(value)) for (const v of value) record(into, v, `${path}[]`);
  else if (value !== null && typeof value === 'object') {
    // A field that some objects at this place have and others lack is `absent` too: becoming optional is a break.
    const at = (k: string) => (path === '' ? k : `${path}.${k}`);
    const present = Object.entries(value).filter(([, v]) => v !== undefined);
    const keys = new Set(present.map(([k]) => k));
    const known = shapes.get(into) ?? new Map<string, Set<string>>();
    shapes.set(into, known);
    const before = known.get(path);
    if (before === undefined) known.set(path, keys);
    else {
      for (const k of before) if (!keys.has(k)) absent(into, at(k));
      for (const k of keys) if (!before.has(k)) absent(into, at(k));
      for (const k of keys) before.add(k);
    }
    for (const [k, v] of present) record(into, v, at(k));
  }
}

function absent(into: Map<string, Set<string>>, path: string): void {
  into.set(path, (into.get(path) ?? new Set<string>()).add('absent'));
}

const observed = (m: ReadonlyMap<string, ReadonlySet<string>>): Observed =>
  Object.fromEntries([...m].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, sorted(v)]));

async function observeTools(): Promise<Pick<Contract, 'toolOutput' | 'meta'>> {
  const outputs = new Map<string, Map<string, Set<string>>>();
  const meta = new Map<string, Set<string>>();
  const keep = (tool: string, r: CallResult): CallResult => {
    if (r.isError) throw new Error(`${tool} failed: ${r.text}`);
    const fields = outputs.get(tool) ?? new Map<string, Set<string>>();
    outputs.set(tool, fields);
    record(fields, r.structured ?? {}, '');
    record(meta, r.meta?.[RESULT_META_KEY], RESULT_META_KEY);
    return r;
  };
  const run = async (t: Connected, calls: Calls): Promise<void> => {
    for (const [tool, args] of calls) keep(tool, await t.call(tool, args));
  };
  const base = await connect();
  await run(base, READS);
  const failed = await base.call('get_product', { sku: 'TENT-2P', scope: 'missing' });
  if (!failed.isError) throw new Error('an unknown scope must be an error');
  record(meta, failed.meta?.[ERROR_META_KEY], ERROR_META_KEY);
  await run(await connect(undefined, { scopes: [testOptimizerScope()] }), OPTIMIZER_READS);
  await run(await connect(undefined, { scopes: [await testAdminScope()] }), ADMIN_READS);
  await run(await connect(undefined, { monitors: MONITORS }), [
    ['list_monitors', {}],
    ['get_monitor_history', { id: 'mon-1' }],
  ]);
  const writer = await connect(new FakeLiveSearch({ admin: { writable: true } }), {
    scopes: [await testAdminScope({}, { writes: true })],
    writes: testWriteHost(),
    onApproval: () => ({ action: 'accept', content: { approve: true } }),
  });
  for (const [tool, args] of WRITES) {
    keep(tool, await writer.call(tool, { ...args, dry_run: true }));
    keep(tool, await writer.call(tool, args));
  }
  keep('delete_search_rule', await writer.call('delete_search_rule', { id: 'rule-1' }));
  const removed = keep(
    'delete_category_rule',
    await writer.call('delete_category_rule', { category_path: 'camping' }),
  );
  keep('list_changes', await writer.call('list_changes'));
  keep('undo_change', await writer.call('undo_change', { id: String(removed.structured?.['change_id']) }));
  return {
    toolOutput: Object.fromEntries(
      [...outputs].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, observed(v)]),
    ),
    meta: observed(meta),
  };
}

// ---- The admin API -------------------------------------------------------------------------------------------------

type Doc = Readonly<Record<string, unknown>>;
const doc = (v: unknown): Doc => (v !== null && typeof v === 'object' ? (v as Doc) : {});
const jsonBody = (v: unknown): Json =>
  stripText(doc(doc(doc(v)['content'])['application/json'])['schema'] ?? null);

function adminApi(api: Doc): Record<string, Operation> {
  const out: Record<string, Operation> = {};
  for (const [path, methods] of Object.entries(doc(api['paths'])))
    for (const [method, raw] of Object.entries(doc(methods))) {
      const op = doc(raw);
      const body = doc(op['requestBody']);
      const parameters = (Array.isArray(op['parameters']) ? op['parameters'] : []).map(doc);
      out[`${method.toUpperCase()} ${path}`] = {
        parameters: Object.fromEntries(
          parameters.map((p) => [
            String(p['name']),
            { in: String(p['in']), required: p['required'] === true, schema: stripText(p['schema'] ?? null) },
          ]),
        ),
        request: jsonBody(body),
        requestRequired: body['required'] === true,
        responses: Object.fromEntries(
          Object.entries(doc(op['responses']))
            .filter(([status]) => status.startsWith('2'))
            .map(([status, r]) => [status, jsonBody(r)]),
        ),
      };
    }
  return out;
}

// ---- The whole surface ---------------------------------------------------------------------------------------------

/** Accepted by every host, for tests only: not part of the contract. */
const TEST_ONLY = ['LB_TEST_ENDPOINT'];
const settings = (keys: readonly string[]): string[] => sorted(keys.filter((k) => !TEST_ONLY.includes(k)));

export async function currentContract(): Promise<Contract> {
  const api = adminOpenApi() as unknown as Doc;
  const { client } = await connect();
  const resources = (await client.listResources()).resources.map((r) => r.uri);
  const templates = (await client.listResourceTemplates()).resourceTemplates.map((r) => r.uriTemplate);
  const flags = (command: string, list: readonly string[]): string[] => [
    command,
    ...list.map((f) => `${command} --${f}`),
  ];
  return {
    tools: Object.fromEntries(
      CORE_TOOLS.map((t) => [t.name, { group: t.group, kind: t.kind, input: stripText(inputJsonSchema(t)) }]),
    ),
    ...(await observeTools()),
    prompts: Object.fromEntries(
      PROMPT_MANIFEST.map((p) => [p.id, stripText(z.toJSONSchema(p.arguments, { io: 'input' }))]),
    ),
    adminApi: adminApi(api),
    adminApiError: stripText(doc(doc(api['components'])['schemas'])['Error'] ?? null),
    remoteExitCodes: { ...REMOTE_EXIT },
    defaultGroups: sorted(DEFAULT_GROUPS),
    names: {
      toolGroups: sorted(TOOL_GROUPS),
      errorCodes: sorted([...Object.values(ErrorCode), ...Object.values(AdminCode)]),
      resources: sorted(resources.filter((u) => !/^livesearch:\/\/scopes\/./.test(u))),
      resourceTemplates: sorted(templates),
      stdioSettings: settings(ENV_KEYS),
      serveSettings: settings(SERVE_ENV_KEYS),
      workerSettings: settings(WORKER_ENV_KEYS),
      commandSettings: sorted([REMOTE_TOKEN_ENV, 'LB_ADMIN_TOKEN']),
      yamlKeys: sorted([
        ...FILE_KEYS,
        ...SCOPE_KEYS.flatMap((k) => [`defaults.${k}`, `scopes.*.${k}`]),
        ...ADMIN_KEYS.flatMap((k) => [`defaults.admin.${k}`, `scopes.*.admin.${k}`]),
      ]),
      passThroughHeaders: sorted(Object.values(PASS_THROUGH_HEADERS)),
      commands: sorted([
        ...COMMAND_NAMES,
        ...CLIENTS.map((c) => `config snippet ${c}`),
        'doctor --remote',
        ...ALWAYS.map((f) => `admin --${f}`),
        ...flags('admin init', INIT_FLAGS),
        ...flags('admin export', EXPORT_FLAGS),
        ...flags('admin import', IMPORT_FLAGS),
        ...flags('rotate-keys', ROTATE_KEYS_FLAGS),
        ...Object.entries(COMMANDS).flatMap(([name, c]) => flags(`admin ${name}`, c.flags)),
      ]),
    },
  };
}

// ---- Comparison ----------------------------------------------------------------------------------------------------

function each<T>(
  what: string,
  before: Readonly<Record<string, T>>,
  after: Readonly<Record<string, T>>,
  compare: (a: T, b: T, name: string) => string[],
): string[] {
  return Object.entries(before).flatMap(([name, a]) => {
    const b = after[name];
    return b === undefined ? [`${what} ${name}: removed`] : compare(a, b, `${what} ${name}`);
  });
}

const fields = (a: Observed, b: Observed, at: string): string[] =>
  each(at, a, b, (was, is, name) => {
    const added = is.filter((t) => !was.includes(t));
    return added.length === 0 ? [] : [`${name}: may now be ${added.join(', ')}`];
  });

const changed = (at: string, a: unknown, b: unknown): string[] =>
  same(a, b) ? [] : [`${at}: changed from ${JSON.stringify(a)} to ${JSON.stringify(b)}`];

function operationBreaks(a: Operation, b: Operation, at: string): string[] {
  return [
    ...each(`${at} parameter`, a.parameters, b.parameters, (x, y, name) => [
      ...changed(`${name} location`, x.in, y.in),
      ...(y.required && !x.required ? [`${name}: now required`] : []),
      ...inputBreaks(x.schema, y.schema, name),
    ]),
    ...Object.entries(b.parameters)
      .filter(([name, p]) => p.required && a.parameters[name] === undefined)
      .map(([name]) => `${at} parameter ${name}: new and required`),
    ...(b.requestRequired && !a.requestRequired ? [`${at}: a body is now required`] : []),
    ...(a.request === null ? [] : inputBreaks(a.request, b.request ?? { type: 'null' }, `${at} body`)),
    ...each(`${at} answer`, a.responses, b.responses, (x, y, name) =>
      x === null ? [] : outputBreaks(x, y ?? {}, name),
    ),
  ];
}

/** One line for each thing `after` breaks for somebody who relies on `before`. */
export function contractBreaks(before: Contract, after: Contract): string[] {
  return [
    ...each('tool', before.tools, after.tools, (a, b, name) => [
      ...changed(`${name} group`, a.group, b.group),
      ...changed(`${name} kind`, a.kind, b.kind),
      ...inputBreaks(a.input, b.input, name),
    ]),
    ...each('result of', before.toolOutput, after.toolOutput, fields),
    ...fields(before.meta, after.meta, '_meta'),
    ...each('prompt', before.prompts, after.prompts, (a, b, name) => inputBreaks(a, b, name)),
    ...each('admin API', before.adminApi, after.adminApi, operationBreaks),
    ...outputBreaks(before.adminApiError, after.adminApiError, 'admin API error'),
    ...each('doctor --remote exit code', before.remoteExitCodes, after.remoteExitCodes, (a, b, name) =>
      changed(name, a, b),
    ),
    ...changed('groups served by default', before.defaultGroups, after.defaultGroups),
    ...each('names', before.names, after.names, (a, b, name) =>
      a.filter((x) => !b.includes(x)).map((x) => `${name}: ${x} removed`),
    ),
  ];
}
