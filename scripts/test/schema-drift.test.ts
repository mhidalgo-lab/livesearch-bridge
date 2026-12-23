// SPDX-License-Identifier: Apache-2.0
// The schema drift watch (P9-09): how changes are sorted, on small schemas, and the run over the committed snapshots.
import { generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { buildSchema } from 'graphql';
import { describe, expect, it } from 'vitest';
import { FAKE_API_KEY, FAKE_ENVIRONMENT_ID } from '../../packages/core/test/harness/index.ts';
import { compareSchemas } from '../schema-compare.ts';
import { documentsFor, runDrift } from '../schema-drift.ts';
import { fixturePath } from '../schema-fixtures.ts';

const BASE = `
  enum Color { RED BLUE }
  enum Unused { A }
  input Filter { name: String!, color: Color }
  input Group { term: String }
  type Item { id: ID!, name: String, color: Color, legacy: String }
  type Other { id: ID, note: String }
  type Query { items(filter: Filter, limit: Int): [Item], other(id: ID): Other }
  type Mutation { save(group: Group): String }
`;
const DOCUMENTS = [
  { name: 'Items', query: 'query Items($filter: Filter) { items(filter: $filter) { id name color } }' },
  { name: 'Save', query: 'mutation Save($group: Group) { save(group: $group) }' },
];
const compare = (from: string, to: string) =>
  compareSchemas(buildSchema(BASE), buildSchema(BASE.replace(from, to)), DOCUMENTS);

describe('compareSchemas', () => {
  it('reports nothing for the same schema', () => {
    expect(compare('', '')).toEqual({ breaking: [], review: [], other: [] });
  });

  it.each([
    [
      'a selected field removed',
      'name: String, color: Color, legacy',
      'color: Color, legacy',
      'Field Item.name was removed.',
    ],
    [
      'a selected field retyped',
      'name: String, color',
      'name: Int, color',
      'Field Item.name changed type from String to Int.',
    ],
    [
      'a passed argument removed',
      'items(filter: Filter, limit: Int)',
      'items(limit: Int)',
      'Argument Query.items(filter:) was removed.',
    ],
    [
      'a required argument added',
      'limit: Int)',
      'limit: Int, store: String!)',
      'Required argument Query.items(store:) was added.',
    ],
    [
      'a sent input field removed',
      'name: String!, color: Color }',
      'name: String! }',
      'Input field Filter.color was removed.',
    ],
    [
      'a required input field added',
      'color: Color }',
      'color: Color, sku: ID! }',
      'Required input field Filter.sku was added.',
    ],
    ['an enum value removed', 'RED BLUE', 'RED', 'Enum value Color.BLUE was removed.'],
    [
      'a field a write would drop',
      'term: String }',
      'term: String, weight: Int }',
      'Optional input field Group.weight was added (a write would not send it back).',
    ],
  ])('%s is breaking', (_what, from, to, expected) => {
    expect(compare(from, to).breaking).toContain(expected);
  });

  it('says which document stopped validating', () => {
    expect(compare('name: String, color', 'color').breaking[0]).toMatch(/^Items is no longer valid: /);
  });

  it.each([
    ['a new value of an enum we read', 'RED BLUE', 'RED BLUE GREEN', 'Enum value Color.GREEN was added.'],
    [
      'a field that became non-null',
      'name: String, color',
      'name: String!, color',
      'Field Item.name changed type from String to String!.',
    ],
    [
      'an optional input field of a read',
      'color: Color }',
      'color: Color, sku: ID }',
      'Optional input field Filter.sku was added.',
    ],
  ])('%s is for review', (_what, from, to, expected) => {
    const drift = compare(from, to);
    expect(drift.breaking).toEqual([]);
    expect(drift.review).toEqual([expected]);
  });

  it.each([
    ['a field we do not select', ', legacy: String', '', 'Field Item.legacy was removed.'],
    ['a field of a query we do not send', 'id: ID, note: String', 'id: ID', 'Field Other.note was removed.'],
    [
      'an optional argument',
      'limit: Int)',
      'limit: Int, sort: String)',
      'Optional argument Query.items(sort:) was added.',
    ],
    ['an enum we never read', 'Unused { A }', 'Unused { A B }', 'Enum value Unused.B was added.'],
  ])('%s is another change', (_what, from, to, expected) => {
    expect(compare(from, to)).toEqual({ breaking: [], review: [], other: [expected] });
  });
});

describe('runDrift', () => {
  const env = { LB_LIVE_ENVIRONMENT_ID: FAKE_ENVIRONMENT_ID, LB_LIVE_API_KEY: FAKE_API_KEY };
  const snapshot = (name: 'catalog-service' | 'search' | 'search-admin') =>
    JSON.parse(gunzipSync(readFileSync(fixturePath(name))).toString('utf8')) as unknown;
  const run = async (settings: Record<string, string>, answer: (url: string) => Response) => {
    const out: string[] = [];
    const urls: string[] = [];
    const code = await runDrift(
      settings,
      async (url) => {
        urls.push(url);
        return answer(url);
      },
      (t) => out.push(t),
    );
    return { code, text: out.join('\n'), urls };
  };

  it('skips without a sandbox key, sending nothing', async () => {
    const r = await run({}, () => new Response(null));
    expect(r).toMatchObject({ code: 0, urls: [] });
    expect(r.text).toContain('skipped');
  });

  it('compares both storefront schemas; the admin one only with its own credential', async () => {
    // The answer of a service that did not change: its own snapshot, told apart by the order of the requests.
    const order = ['catalog-service', 'search'] as const;
    let i = 0;
    const r = await run(env, () => Response.json({ data: snapshot(order[i++] as 'search') }));
    expect(r.code).toBe(0);
    expect(r.urls).toHaveLength(2);
    expect(r.text).toContain('### catalog-service');
    expect(r.text).toContain('Breaking for our documents: none');
    expect(r.text).not.toContain('search-admin');
  });

  it('fails when a schema cannot be read, without printing what the service said', async () => {
    const r = await run(env, () =>
      Response.json({ errors: [{ message: 'secret detail' }] }, { status: 403 }),
    );
    expect(r.code).toBe(2);
    expect(r.text).toContain('HTTP 403');
    expect(r.text).not.toContain('secret detail');
    expect(r.text).not.toContain(FAKE_API_KEY);
  });

  it('signs the admin introspection when the admin key pair is set', async () => {
    const { privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    });
    const order = ['catalog-service', 'search', 'search-admin'] as const;
    let i = 0;
    const r = await run(
      { ...env, LB_LIVE_ADMIN_API_KEY: 'lb-test-admin-key-0001', LB_LIVE_ADMIN_PRIVATE_KEY: privateKey },
      () => Response.json({ data: snapshot(order[i++] as 'search') }),
    );
    expect(r.code).toBe(0);
    expect(r.urls).toHaveLength(3);
    expect(r.text).toContain('### search-admin');
  });

  it('refuses half an admin credential', async () => {
    const r = await run(
      { ...env, LB_LIVE_ADMIN_API_KEY: 'lb-test-admin-key-0001' },
      () => new Response(null),
    );
    expect(r).toMatchObject({ code: 2, urls: [] });
  });

  it('knows which documents go to which API', () => {
    expect(documentsFor('search-admin').map((d) => d.name)).toContain('LbAdminSynonyms');
    expect(documentsFor('search').map((d) => d.name)).not.toContain('LbVariants');
  });
});
