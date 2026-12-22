// SPDX-License-Identifier: Apache-2.0
import type { CacheClass } from '../cache.ts';

/** `storefront`: Catalog Service, Live Search and Commerce Optimizer. `admin`: the Live Search admin API (ADR-0020). */
export type DocumentApi = 'storefront' | 'admin';

declare const resultType: unique symbol;

/**
 * A static GraphQL document with hand-written result and variable types (ADR-0007).
 *
 * Documents are module-level constants. Every value travels as a GraphQL variable (THREAT_MODEL T2), so a document
 * never depends on input. `defineDocument` enforces what it can at definition time: one named query, no string
 * literals, no comments, no subscriptions, and no mutations (v1 is read-only, ADR-0010).
 */
export interface GraphQLDocument<
  TData,
  TVars extends Record<string, unknown>,
  TApi extends DocumentApi = 'storefront',
> {
  /** Which API the document is sent to; each client accepts only its own (ADR-0020). */
  readonly api: TApi;
  /** Operation name, used in logs (never the variables). */
  readonly name: string;
  readonly query: string;
  /** How long a response may be reused (P2-15). */
  readonly cache: CacheClass;
  /** A response cap of its own, for documents whose one response is large by design (`categories`). */
  readonly maxResponseBytes?: number;
  /** Type-level only. */
  readonly [resultType]?: { data: TData; variables: TVars };
}

export type AdminDocument<TData, TVars extends Record<string, unknown>> = GraphQLDocument<
  TData,
  TVars,
  'admin'
>;

export type DocumentData<D> =
  D extends GraphQLDocument<infer T, Record<string, unknown>, DocumentApi> ? T : never;
export type DocumentVariables<D> = D extends GraphQLDocument<unknown, infer V, DocumentApi> ? V : never;

const OPERATION_RE = /^\s*(query|mutation|subscription)\s+([A-Za-z_][A-Za-z0-9_]*)/;

/** True when the document's first selection set closes at the end of the text (no second operation or fragment). */
function singleOperation(query: string): boolean {
  let depth = 0;
  let opened = false;
  for (let i = 0; i < query.length; i++) {
    const ch = query[i];
    if (ch === '#') return false; // comments could hide braces; static documents need none
    if (ch === '{') {
      depth++;
      opened = true;
    } else if (ch === '}') {
      depth--;
      if (depth < 0) return false;
      if (depth === 0) return query.slice(i + 1).trim() === '';
    }
  }
  return opened && depth === 0;
}

export class DocumentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DocumentError';
  }
}

/** Every document defined in this process, for the schema contract test. Definitions only, never request data. */
const DEFINED: GraphQLDocument<unknown, Record<string, unknown>, DocumentApi>[] = [];

/** Identity of every document `defineDocument` made: a hand-built object is never one of these (ADR-0020). */
const MADE = new WeakSet<object>();

/** True only for an object `defineDocument` returned. The admin client sends nothing else. */
export const isDefinedDocument = (doc: unknown): boolean =>
  typeof doc === 'object' && doc !== null && MADE.has(doc);

export function definedDocuments(): readonly GraphQLDocument<
  unknown,
  Record<string, unknown>,
  DocumentApi
>[] {
  return DEFINED;
}

export interface DocumentOptions {
  /** Default `none`: responses are not reused. */
  readonly cache?: CacheClass;
  readonly maxResponseBytes?: number;
  /** Default `storefront`. `admin` documents go to the admin API through `queryAdmin` only (ADR-0020). */
  readonly api?: DocumentApi;
}

export function defineDocument<TData, TVars extends Record<string, unknown> = Record<string, never>>(
  query: string,
  options: DocumentOptions & { readonly api: 'admin' },
): AdminDocument<TData, TVars>;
export function defineDocument<TData, TVars extends Record<string, unknown> = Record<string, never>>(
  query: string,
  options?: DocumentOptions & { readonly api?: 'storefront' },
): GraphQLDocument<TData, TVars>;
export function defineDocument<TData, TVars extends Record<string, unknown> = Record<string, never>>(
  query: string,
  options: DocumentOptions = {},
): GraphQLDocument<TData, TVars, DocumentApi> {
  const op = OPERATION_RE.exec(query);
  if (!op?.[2]) throw new DocumentError('GraphQL documents must start with a named query.');
  if (op[1] !== 'query') {
    throw new DocumentError(`Document ${op[2]} is a ${op[1]}; this server only reads (ADR-0010).`);
  }
  // String literals are how input sneaks into a document. Values must be variables instead (T2).
  if (query.includes('"')) {
    throw new DocumentError(`Document ${op[2]} contains a string literal; pass values as GraphQL variables.`);
  }
  if (!singleOperation(query)) {
    throw new DocumentError(`Document ${op[2]} must hold exactly one operation and nothing after it.`);
  }
  if (DEFINED.some((d) => d.name === op[2])) throw new DocumentError(`Duplicate document name ${op[2]}.`);
  const api = options.api ?? 'storefront';
  if (api !== 'storefront' && api !== 'admin')
    throw new DocumentError(`Document ${op[2]} has an unknown API.`);
  const doc = Object.freeze({
    api,
    name: op[2],
    query: query.trim(),
    cache: options.cache ?? 'none',
    ...(options.maxResponseBytes === undefined ? {} : { maxResponseBytes: options.maxResponseBytes }),
  });
  DEFINED.push(doc);
  MADE.add(doc);
  return doc;
}

// ---- mutations (ADR-0021)

declare const mutationBrand: unique symbol;

/**
 * A static admin mutation. A type of its own: the read clients take `GraphQLDocument`s and refuse anything
 * `defineDocument` did not make, and only the write pipeline sends one of these (`mutateAdmin`, with a claim ticket).
 */
export interface MutationDocument<TVars extends Record<string, unknown>> {
  readonly api: 'admin';
  readonly name: string;
  readonly query: string;
  readonly cache: 'none';
  readonly [mutationBrand]: { variables: TVars };
}

const MUTATIONS: MutationDocument<Record<string, unknown>>[] = [];
const MADE_MUTATIONS = new WeakSet<object>();

/** True only for an object `defineMutation` returned. */
export const isDefinedMutation = (doc: unknown): boolean =>
  typeof doc === 'object' && doc !== null && MADE_MUTATIONS.has(doc);

/** Every mutation defined in this process (the schema contract test and the test that pins the list). */
export const definedMutations = (): readonly MutationDocument<Record<string, unknown>>[] => MUTATIONS;

/** The same rules as `defineDocument`, for exactly one named mutation. */
export function defineMutation<TVars extends Record<string, unknown>>(
  query: string,
): MutationDocument<TVars> {
  const op = OPERATION_RE.exec(query);
  if (!op?.[2] || op[1] !== 'mutation')
    throw new DocumentError('Write documents must start with a named mutation.');
  if (query.includes('"'))
    throw new DocumentError(`Document ${op[2]} contains a string literal; pass values as GraphQL variables.`);
  if (!singleOperation(query))
    throw new DocumentError(`Document ${op[2]} must hold exactly one operation and nothing after it.`);
  if (DEFINED.some((d) => d.name === op[2]) || MUTATIONS.some((d) => d.name === op[2]))
    throw new DocumentError(`Duplicate document name ${op[2]}.`);
  const doc = Object.freeze({
    api: 'admin' as const,
    name: op[2],
    query: query.trim(),
    cache: 'none' as const,
  }) as unknown as MutationDocument<TVars>;
  MUTATIONS.push(doc as unknown as MutationDocument<Record<string, unknown>>);
  MADE_MUTATIONS.add(doc);
  return doc;
}
