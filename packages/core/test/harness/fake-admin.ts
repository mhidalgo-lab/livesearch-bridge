// SPDX-License-Identifier: Apache-2.0
// The admin side of the fake upstream (ADR-0020): `POST /search-admin/graphql` over the synthetic outdoor store.
// Like the real gateway it answers HTTP 403 with an empty body when the API key is wrong or `x-gw-signature` is not a
// valid, unexpired RS256 JWT of the test key pair (every cause looks the same), lets a wrong environment id through
// and fails it per field on HTTP 200 (`Unknown environment`), and needs the three store scope headers. It answers by
// root field name from `answers`; tool authors add or replace answers with `setAnswer`. It refuses every mutation.
import { FAKE_ENVIRONMENT_ID, FAKE_STORE } from './catalog.ts';

export const FAKE_ADMIN_API_KEY = 'lb-test-admin-api-key-0001';
export const FAKE_ADMIN_PATH = '/search-admin/graphql';

const DASHES = '-'.repeat(5);

export interface AdminTestKeys {
  /** The PKCS#8 PEM of the test private key (built at test time; nothing is committed). */
  readonly privatePem: string;
  readonly publicKey: Awaited<ReturnType<typeof crypto.subtle.importKey>>;
}

let keys: Promise<AdminTestKeys> | undefined;

/** A fresh RSA key pair, generated once per test process. */
export function adminTestKeys(): Promise<AdminTestKeys> {
  keys ??= (async () => {
    const pair = (await crypto.subtle.generateKey(
      {
        name: 'RSASSA-PKCS1-v1_5',
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: 'SHA-256',
      },
      true,
      ['sign', 'verify'],
    )) as { privateKey: never; publicKey: never };
    const der = new Uint8Array((await crypto.subtle.exportKey('pkcs8', pair.privateKey)) as ArrayBuffer);
    let binary = '';
    for (const b of der) binary += String.fromCharCode(b);
    const lines = btoa(binary).match(/.{1,64}/g) ?? [];
    return {
      privatePem: `${DASHES}BEGIN PRIVATE KEY${DASHES}\n${lines.join('\n')}\n${DASHES}END PRIVATE KEY${DASHES}\n`,
      publicKey: pair.publicKey,
    };
  })();
  return keys;
}

/** What an answer function receives. */
export interface AdminCall {
  readonly operationName: string;
  readonly variables: Record<string, unknown>;
  readonly headers: Record<string, string>;
}

/** Return this from an answer to make the field fail like the service does: null data and an error at its path. */
export class AdminFieldError {
  // No parameter properties: the smoke test runs this file with Node's type stripping.
  readonly message: string;
  readonly extensions?: Record<string, unknown> | undefined;
  constructor(message: string, extensions?: Record<string, unknown>) {
    this.message = message;
    this.extensions = extensions;
  }
}

/** A canned answer for one root field: the value or a function of the call. Return `null` for "nothing set". */
export type AdminAnswer = unknown | ((call: AdminCall) => unknown);

export interface RecordedAdminRequest extends AdminCall {
  readonly url: string;
  readonly query: string;
  /** Root fields the document selects. */
  readonly rootFields: readonly string[];
  /** The decoded JWT claims, when the signature verified. */
  readonly claims?: Record<string, unknown>;
}

export interface FakeAdminOptions {
  /** Respond with this HTTP status to every request (error tests). */
  readonly status?: number;
  /** Respond 503 this many times before answering normally. */
  readonly failFirst?: number;
  /**
   * Seconds since the epoch the gateway uses to judge `exp`. Default: the clock of the test context that calls this
   * fake when it injects one (`testContext({ clock })`), else the real clock.
   */
  readonly now?: () => number;
  /** API keys the fake accepts; default: `FAKE_ADMIN_API_KEY` only. */
  readonly apiKeys?: readonly string[];
  /** The data space the fake serves; default: the synthetic store's. */
  readonly environmentId?: string;
  /** Answers by root field, added to the defaults. */
  readonly answers?: Readonly<Record<string, AdminAnswer>>;
  /**
   * Accept the four mutations the write pipeline sends and keep their effect, like the service does (write probe,
   * 2026-12-22): the lists are replaced whole and defaults are filled in. Default false: every mutation is refused.
   */
  readonly writable?: boolean;
}

/** How the next mutation goes wrong. `lost`: it is stored but the answer never comes (a timeout after the write). */
export type MutationFault = 'reject' | 'error' | 'unavailable' | 'lost' | 'ignored';

const b64urlToBytes = (text: string): Uint8Array => {
  const b64 = text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4);
  const bin = atob(b64);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
};

/** The names selected at the top level of a document's first operation. */
export function rootFieldsOf(query: string): string[] {
  const start = query.indexOf('{');
  if (start < 0) return [];
  const names: string[] = [];
  let depth = 0;
  let parens = 0;
  let word = '';
  const flush = () => {
    if (depth === 1 && parens === 0 && word !== '') names.push(word);
    word = '';
  };
  for (let i = start; i < query.length; i++) {
    const ch = query[i] as string;
    if (ch === '(') {
      flush();
      parens++;
    } else if (ch === ')') parens--;
    else if (parens > 0) continue;
    else if (ch === '{') {
      flush();
      depth++;
    } else if (ch === '}') {
      flush();
      depth--;
      if (depth === 0) break;
    } else if (/[A-Za-z0-9_]/.test(ch)) word += ch;
    else flush();
  }
  return names;
}

function defaultAnswers(): Record<string, AdminAnswer> {
  return {
    // The connection check (`LbAdminProbe`) selects `__typename` only.
    __typename: 'Query',
    synonyms: {
      synonymsGroups: [
        { id: 'syn-1', type: 'EQUIVALENT', anchor: null, terms: ['tent', 'shelter', 'bivvy'] },
        { id: 'syn-2', type: 'ONE_WAY', anchor: 'jacket', terms: ['parka', 'anorak'] },
      ],
    },
    // Shapes follow the admin schema snapshot (scripts/fixtures/search-admin-schema.json.gz); the shape test
    // `scripts/test/fake-admin-shape.test.ts` checks every default against it.
    queryRules: {
      queryRules: [
        {
          id: 'rule-1',
          name: 'Boost lanterns',
          description: 'Lanterns first for lighting searches',
          status: 'ACTIVE',
          ruleType: 'SEARCH_QUERY',
          rankingType: 'NONE',
          queryConditionGroup: {
            joinOperator: 'AND',
            queryConditions: [{ type: 'CONTAINS', value: 'lamp' }],
          },
          events: [
            { action: { type: 'BOOST', slot: 1 }, targetType: 'SKU', targetValue: 'GLOW-OK', notes: null },
          ],
          timeframe: null,
          preview: false,
          trendingWindow: null,
          lastUpdatedAt: '2026-01-15T10:00:00.000Z',
          rankingBoost: null,
        },
        {
          id: 'rule-2',
          name: 'Bury discontinued',
          description: '',
          status: 'INACTIVE',
          ruleType: 'SEARCH_QUERY',
          rankingType: 'NONE',
          queryConditionGroup: { joinOperator: 'AND', queryConditions: [] },
          events: [],
          timeframe: null,
          preview: false,
          trendingWindow: null,
          lastUpdatedAt: '2026-02-01T09:30:00.000Z',
          rankingBoost: null,
        },
      ],
    },
    categoryRules: {
      categoryRules: [
        {
          ruleId: 'crule-1',
          rankingType: 'NONE',
          trendingWindow: null,
          applyToSubcategories: false,
          parentRuleId: null,
          ruleUpdated: '2026-01-20T08:00:00.000Z',
          categoryId: '10',
          categoryName: 'Camping',
          level: 2,
          parentId: 2,
          children: ['camping/lighting'],
          urlPath: 'camping',
          path: 'camping',
          rankingBoost: null,
        },
      ],
    },
    // Shapes follow the admin schema snapshot (P7-06): the legacy surface is empty by default, the paged one holds
    // two facets, and the attribute metadata marks `price` and `material` filterable in search.
    facetsConfiguration: { facetsConfig: [] },
    facetConfigurationsCS: {
      items: [
        {
          id: 'facet-color',
          title: 'Color',
          attributeCode: 'color',
          displayMode: 'PINNED',
          valueMaxCount: 10,
          valueSort: { type: 'COUNT' },
          aggregation: { aggregationType: 'TERM' },
          multiValueMatchMode: 'MATCH_ANY',
          position: 1,
        },
        {
          id: 'facet-material',
          title: 'Material',
          attributeCode: 'material',
          displayMode: 'DYNAMIC',
          valueMaxCount: 10,
          valueSort: { type: 'ALPHABETICAL' },
          aggregation: { aggregationType: 'TERM' },
          multiValueMatchMode: 'MATCH_ANY',
          position: 2,
        },
      ],
      totalCount: 2,
    },
    productAttributeMetadata: {
      attributes: [
        {
          attributeCode: 'color',
          label: 'Color',
          dataType: 'string',
          filterableInSearch: true,
          deleted: false,
        },
        {
          attributeCode: 'material',
          label: 'Material',
          dataType: 'string',
          filterableInSearch: true,
          deleted: false,
        },
        {
          attributeCode: 'weight',
          label: 'Weight',
          dataType: 'decimal',
          filterableInSearch: true,
          deleted: false,
        },
        {
          attributeCode: 'brand',
          label: 'Brand',
          dataType: 'string',
          filterableInSearch: false,
          deleted: false,
        },
      ],
    },
    analytics: {
      summary: {
        uniqueSearches: 1200,
        clickThruRate: 0.42,
        conversionRate: 0.05,
        zeroResultsRate: 0.03,
        averageClickPos: 2.4,
      },
      popularResults: [
        {
          topSku: 'GLOW-OK',
          productName: 'Glow Basic Lamp',
          imageUrl: null,
          impressions: 900,
          revenue: 1250.5,
        },
      ],
      zeroResults: [{ searchQuery: 'hammock', count: 14 }],
      uniqueSearchResults: [{ searchQuery: 'lamp', refinements: 3, count: 310 }],
    },
    queryConfiguration: null,
    storeConfiguration: null,
  };
}

export class FakeAdmin {
  readonly requests: RecordedAdminRequest[] = [];
  /** Mutations the fake was sent and refused (tests assert it stays empty). */
  readonly refusedMutations: string[] = [];
  /** Mutations that were accepted, in order (`writable` only). */
  readonly mutations: RecordedAdminRequest[] = [];
  /** Makes the next mutation go wrong. */
  nextFault: MutationFault | undefined;
  /** Runs before each accepted mutation: a test can change the state behind the pipeline's back. */
  beforeMutation: (() => void) | undefined;
  readonly answers: Record<string, AdminAnswer>;
  readonly #opts: FakeAdminOptions;
  #failures = 0;
  #clock: (() => number) | undefined;

  constructor(options: FakeAdminOptions = {}) {
    this.#opts = options;
    this.answers = { ...defaultAnswers(), ...(options.answers ?? {}) };
    if (options.writable === true) {
      this.answers['defaultQueryRule'] ??= { defaultQueryRule: null };
      // One category without a rule beside the default one, and details that follow the list.
      (this.answers['categoryRules'] as { categoryRules: unknown[] }).categoryRules.push({
        ruleId: null,
        rankingType: null,
        trendingWindow: null,
        applyToSubcategories: null,
        parentRuleId: null,
        ruleUpdated: null,
        categoryId: '11',
        categoryName: 'Lighting',
        level: 3,
        parentId: 10,
        children: [],
        urlPath: 'camping/lighting',
        path: 'camping/lighting',
        rankingBoost: null,
      });
      this.answers['categoryRuleDetail'] ??= (c: AdminCall) => {
        const all = (this.answers['categoryRules'] as { categoryRules: Array<Record<string, unknown>> })
          .categoryRules;
        const hit = all.find((x) => x['path'] === c.variables['path'] && x['ruleId']);
        return hit === undefined ? null : { events: [], ...hit };
      };
    }
  }

  /**
   * Judges `exp` by this clock (milliseconds, like `Clock.now`) unless the fake was given its own `now`: the
   * gateway and the tools then agree on the time. The expiry check itself is unchanged.
   */
  followClock(clock: { now(): number }): this {
    this.#clock = () => clock.now() / 1000;
    return this;
  }

  /** Adds or replaces the answer for a root field. */
  setAnswer(field: string, answer: AdminAnswer): this {
    this.answers[field] = answer;
    return this;
  }

  /** True for a request to the admin path (how `FakeLiveSearch.fetch` decides to delegate here). */
  static handles(url: string): boolean {
    try {
      return new URL(url).pathname === FAKE_ADMIN_PATH;
    } catch {
      return false;
    }
  }

  readonly handle = async (url: string, init: RequestInit): Promise<Response> => {
    const headers: Record<string, string> = {};
    new Headers(init.headers).forEach((v, k) => {
      headers[k] = v;
    });
    const body = JSON.parse(String(init.body ?? '{}')) as {
      query?: string;
      operationName?: string;
      variables?: Record<string, unknown>;
    };
    const query = body.query ?? '';
    const rootFields = rootFieldsOf(query);
    const call: RecordedAdminRequest = {
      url,
      query,
      rootFields,
      operationName: body.operationName ?? '',
      variables: body.variables ?? {},
      headers,
    };
    const claims = await this.#verify(headers);
    this.requests.push(claims === undefined ? call : { ...call, claims });
    if (this.#opts.status !== undefined)
      return json({ errors: [{ message: 'forced status' }] }, this.#opts.status);
    if ((this.#opts.failFirst ?? 0) > this.#failures) {
      this.#failures++;
      return new Response('unavailable', { status: 503 });
    }
    // Every credential problem looks the same: HTTP 403, empty body.
    if (
      !(this.#opts.apiKeys ?? [FAKE_ADMIN_API_KEY]).includes(headers['x-api-key'] ?? '') ||
      claims === undefined
    )
      return new Response(null, { status: 403 });
    if (this.#opts.writable === true && /^\s*mutation\s/.test(query)) return this.#mutate(call);
    if (!/^\s*query\s/.test(query)) {
      this.refusedMutations.push(call.operationName);
      return json({ errors: [{ message: 'The fake admin upstream is read-only.' }] }, 400);
    }
    const perField = (message: string, extensions?: Record<string, unknown>) =>
      json({
        data: Object.fromEntries(rootFields.map((f) => [f, null])),
        errors: rootFields.map((f) => ({ message, path: [f], ...(extensions ? { extensions } : {}) })),
      });
    if (headers['magento-environment-id'] !== (this.#opts.environmentId ?? FAKE_ENVIRONMENT_ID))
      return perField('Unknown environment');
    if (
      headers['magento-website-code'] !== FAKE_STORE.websiteCode ||
      headers['magento-store-code'] !== FAKE_STORE.storeCode ||
      headers['magento-store-view-code'] !== FAKE_STORE.storeViewCode
    ) {
      return perField('Validation error(s)', {
        errorCode: 'BAD_USER_INPUT',
        errorType: 'ValidationError',
        validationErrors: ['Missing or unknown store scope header'],
      });
    }
    const data: Record<string, unknown> = {};
    const errors: unknown[] = [];
    for (const field of rootFields) {
      if (!(field in this.answers)) {
        return json({
          errors: [
            { message: `Cannot query field "${field}"`, extensions: { classification: 'ValidationError' } },
          ],
        });
      }
      const answer = this.answers[field];
      const value = typeof answer === 'function' ? await (answer as (c: AdminCall) => unknown)(call) : answer;
      if (value instanceof AdminFieldError) {
        data[field] = null;
        errors.push({
          message: value.message,
          path: [field],
          ...(value.extensions ? { extensions: value.extensions } : {}),
        });
      } else data[field] = value;
    }
    return json(errors.length > 0 ? { data, errors } : { data });
  };

  #mutate(call: RecordedAdminRequest): Response {
    const fault = this.nextFault;
    this.nextFault = undefined;
    if (fault === 'reject') return json({ errors: [{ message: 'Validation error(s)' }] }, 400);
    if (fault === 'error') return new Response('error', { status: 500 });
    if (fault === 'unavailable') return new Response('unavailable', { status: 503 });
    this.beforeMutation?.();
    this.mutations.push(call);
    const field = call.rootFields[0] as string;
    const ok = () => json({ data: Object.fromEntries([[field, { message: 'OK' }]]) });
    if (fault === 'ignored') return ok();
    const event = (e: Record<string, unknown>, slot: number) => ({
      ...e,
      action: { slot, ...(e['action'] as object) },
      notes: e['notes'] ?? '',
    });
    const v = call.variables;
    if (field === 'synonyms') this.answers['synonyms'] = { synonymsGroups: v['items'] };
    else if (field === 'queryRules')
      this.answers['queryRules'] = {
        queryRules: (v['items'] as Array<Record<string, unknown>>).map((r) => ({
          description: '',
          queryConditionGroup: null,
          timeframe: null,
          preview: false,
          rankingType: 'NONE',
          trendingWindow: 'THREE',
          ruleType: 'SEARCH_QUERY',
          rankingBoost: 5,
          lastUpdatedAt: '2026-12-22T04:00:00.000000Z',
          ...r,
          events: ((r['events'] as Array<Record<string, unknown>>) ?? []).map((e) => event(e, -1)),
        })),
      };
    else if (field === 'categoryRule') {
      const rule = v['rule'] as Record<string, unknown>;
      const known = this.answers['categoryRules'] as { categoryRules: Array<Record<string, unknown>> };
      const category = known.categoryRules.find((c) => c['categoryId'] === rule['categoryId']);
      if (category === undefined) return json({ errors: [{ message: 'Unknown category' }] }, 400);
      Object.assign(category, {
        trendingWindow: null,
        parentRuleId: null,
        rankingBoost: 5,
        ruleUpdated: '2026-12-22T04:00:00.000Z',
        ...rule,
        ruleId: rule['ruleId'] ?? `crule-new-${this.mutations.length}`,
        events: ((rule['events'] as Array<Record<string, unknown>>) ?? []).map((e) => event(e, 0)),
      });
      delete category['preview'];
    } else if (field === 'deleteCategoryRule') {
      const known = this.answers['categoryRules'] as { categoryRules: Array<Record<string, unknown>> };
      const category = known.categoryRules.find((c) => c['categoryId'] === v['categoryId']);
      if (category) Object.assign(category, { ruleId: null, rankingType: null, events: null });
    } else return json({ errors: [{ message: `Cannot query field "${field}"` }] }, 400);
    if (fault === 'lost') throw new TypeError('connection reset');
    return ok();
  }

  /** The claims when `x-gw-signature` is a valid RS256 JWT of the test key pair that has not expired. */
  async #verify(headers: Record<string, string>): Promise<Record<string, unknown> | undefined> {
    const token = headers['x-gw-signature'];
    if (token === undefined) return undefined;
    const parts = token.split('.');
    if (parts.length !== 3) return undefined;
    try {
      const [h, c, s] = parts as [string, string, string];
      const header = JSON.parse(new TextDecoder().decode(b64urlToBytes(h))) as Record<string, unknown>;
      if (header['alg'] !== 'RS256') return undefined;
      const ok = await crypto.subtle.verify(
        'RSASSA-PKCS1-v1_5',
        (await adminTestKeys()).publicKey,
        b64urlToBytes(s) as never,
        new TextEncoder().encode(`${h}.${c}`),
      );
      if (!ok) return undefined;
      const claims = JSON.parse(new TextDecoder().decode(b64urlToBytes(c))) as Record<string, unknown>;
      const now = (this.#opts.now ?? this.#clock ?? (() => Date.now() / 1000))();
      if (typeof claims['exp'] === 'number' && claims['exp'] <= now) return undefined;
      return claims;
    } catch {
      return undefined;
    }
  }
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}
