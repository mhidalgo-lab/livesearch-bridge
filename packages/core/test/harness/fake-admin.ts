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
  constructor(
    readonly message: string,
    readonly extensions?: Record<string, unknown>,
  ) {}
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
  /** Seconds since the epoch the gateway uses to judge `exp`; default: the real clock. */
  readonly now?: () => number;
  /** API keys the fake accepts; default: `FAKE_ADMIN_API_KEY` only. */
  readonly apiKeys?: readonly string[];
  /** The data space the fake serves; default: the synthetic store's. */
  readonly environmentId?: string;
  /** Answers by root field, added to the defaults. */
  readonly answers?: Readonly<Record<string, AdminAnswer>>;
}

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
        { id: 'syn-1', type: 'MULTIWAY', anchor: null, terms: ['tent', 'shelter', 'bivvy'] },
        { id: 'syn-2', type: 'ONEWAY', anchor: 'jacket', terms: ['parka', 'anorak'] },
      ],
    },
    queryRules: {
      queryRules: [
        {
          id: 'rule-1',
          name: 'Boost lanterns',
          description: 'Lanterns first for lighting searches',
          status: 'ENABLED',
          ruleType: 'BOOST',
          rankingType: 'MANUAL',
          queryConditionGroup: {
            operator: 'AND',
            conditions: [{ type: 'QUERY', operator: 'CONTAINS', value: 'lamp' }],
          },
          events: [],
          timeframe: { start: null, end: null },
          preview: null,
          trendingWindow: null,
          lastUpdatedAt: '2026-01-15T10:00:00.000Z',
          rankingBoost: [{ sku: 'GLOW-OK', position: 1 }],
        },
        {
          id: 'rule-2',
          name: 'Hide discontinued',
          description: '',
          status: 'DISABLED',
          ruleType: 'BURY',
          rankingType: 'MANUAL',
          queryConditionGroup: { operator: 'AND', conditions: [] },
          events: [],
          timeframe: { start: null, end: null },
          preview: null,
          trendingWindow: null,
          lastUpdatedAt: '2026-02-01T09:30:00.000Z',
          rankingBoost: [],
        },
      ],
    },
    categoryRules: {
      categoryRules: [
        { path: 'camping', name: 'Camping', ruleCount: 1, status: 'ENABLED' },
        { path: 'camping/lighting', name: 'Lighting', ruleCount: 0, status: 'ENABLED' },
      ],
    },
    facetsConfiguration: {
      facetsConfig: [
        { attribute: 'color', displayName: 'Color', position: 1, enabled: true },
        { attribute: 'material', displayName: 'Material', position: 2, enabled: true },
      ],
    },
    facetConfigurationsCS: {
      items: [
        { id: 'facet-color', attribute: 'color', displayMode: 'SWATCH', position: 1, enabled: true },
        { id: 'facet-material', attribute: 'material', displayMode: 'LIST', position: 2, enabled: true },
      ],
      totalCount: 2,
      pageInfo: { currentPage: 1, pageSize: 50, totalPages: 1 },
    },
    productAttributeMetadata: {
      items: [
        { attribute: 'color', label: 'Color', filterable: true, sortable: false, searchable: true },
        { attribute: 'material', label: 'Material', filterable: true, sortable: false, searchable: true },
        { attribute: 'price', label: 'Price', filterable: true, sortable: true, searchable: false },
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
  readonly answers: Record<string, AdminAnswer>;
  readonly #opts: FakeAdminOptions;
  #failures = 0;

  constructor(options: FakeAdminOptions = {}) {
    this.#opts = options;
    this.answers = { ...defaultAnswers(), ...(options.answers ?? {}) };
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
      const now = (this.#opts.now ?? (() => Date.now() / 1000))();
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
