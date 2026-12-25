// SPDX-License-Identifier: Apache-2.0
// The single upstream GraphQL client (ADR-0007, ADR-0009). Created per call: it spends the call's budget, runs under
// the credential's limiter, and logs with the call's logger. Documents are static constants and every value is a
// variable (THREAT_MODEL T2). The key is read from its `Secret` at one place: the request headers below.
import { CACHE_TTL_MS } from '../cache.ts';
import { HARD_LIMITS, type ToolContext, uuidV4 } from '../context.ts';
import { ErrorCode, isLbError, LbError } from '../errors.ts';
import { endpointFor, optimizerEndpoint } from '../livesearch/endpoints.ts';
import { customerGroupHash, type StoreScope, scopeFingerprint } from '../livesearch/scope.ts';
import type { Logger } from '../logger.ts';
import { noRedirects } from '../outbound.ts';
import { redact } from '../redact.ts';
import { USER_AGENT } from '../version.ts';
import type { DocumentApi, GraphQLDocument } from './document.ts';

/** A GraphQL error or warning, sanitised: redacted, truncated, only known fields kept. Never the raw body. */
export interface UpstreamMessage {
  readonly message: string;
  readonly path?: readonly (string | number)[];
  readonly code?: string;
}

export interface QueryResult<T> {
  readonly data: T;
  /**
   * Field errors that came with data, and `extensions.valueCompletion` entries (non-fatal problems such as a null
   * in a non-null field). Upstream text: shown only inside the envelope.
   */
  readonly warnings: readonly UpstreamMessage[];
  /** Upstream attempts; 0 when the response came from the cache. */
  readonly attempts: number;
  /** Set when the response came from the response cache: its age in milliseconds. */
  readonly cachedAgeMs?: number;
}

export const DEFAULT_MAX_ATTEMPTS = 3;
const BACKOFF_BASE_MS = 250;
const BACKOFF_CAP_MS = 4_000;
/** A server asking us to wait longer than this ends the call instead. */
const MAX_RETRY_AFTER_MS = 10_000;
const ERROR_BODY_BYTES = 8_192;
const MAX_MESSAGE_CHARS = 500;
const MAX_MESSAGES = 20;

type Attempt =
  | { readonly kind: 'ok'; readonly body: unknown; readonly bytes: number }
  | { readonly kind: 'retry'; readonly error: LbError; readonly retryAfterMs: number | undefined };

export interface ClientOptions {
  readonly sleep?: (ms: number) => Promise<void>;
  /** Jitter source in [0, 1). */
  readonly jitter?: () => number;
  readonly maxAttempts?: number;
  /** `false`: neither read nor fill the response cache (a connection check must reach Live Search). */
  readonly cache?: boolean;
}

/**
 * Parsed JSON takes several times its wire size in memory; the cache counts this multiple of the response bytes so
 * its byte bound stays near the real heap cost.
 */
const HEAP_PER_WIRE_BYTE = 4;

export function sanitizeMessages(raw: unknown): UpstreamMessage[] {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, MAX_MESSAGES).map((e: unknown) => {
    const obj = (e && typeof e === 'object' ? e : {}) as Record<string, unknown>;
    const ext = (
      obj['extensions'] && typeof obj['extensions'] === 'object' ? obj['extensions'] : {}
    ) as Record<string, unknown>;
    const message = redact(typeof obj['message'] === 'string' ? obj['message'] : 'Unknown error').slice(
      0,
      MAX_MESSAGE_CHARS,
    );
    const path = Array.isArray(obj['path'])
      ? obj['path']
          .filter((p): p is string | number => typeof p === 'string' || typeof p === 'number')
          .slice(0, 20)
      : undefined;
    const code =
      typeof ext['classification'] === 'string'
        ? ext['classification']
        : typeof ext['code'] === 'string'
          ? ext['code']
          : typeof ext['errorCode'] === 'string'
            ? ext['errorCode']
            : undefined;
    return {
      message,
      ...(path ? { path } : {}),
      ...(code ? { code: code.slice(0, 64) } : {}),
    };
  });
}

/** Parse Retry-After (seconds or HTTP date) into milliseconds. */
function retryAfterMs(header: string | null, now: number): number | undefined {
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const at = Date.parse(header);
  return Number.isNaN(at) ? undefined : Math.max(0, at - now);
}

function discard(res: Response): void {
  if (res.body && !res.bodyUsed) res.body.cancel().catch(() => undefined);
}

/** Read at most `max` bytes. Throws LB_LIMIT_RESPONSE_TOO_LARGE as soon as the body goes over (before parsing). */
export async function readCapped(
  res: Response,
  max: number,
  hint = 'Ask for fewer rows (limit) or leave out facets.',
): Promise<Uint8Array> {
  const tooLarge = () =>
    new LbError(
      ErrorCode.LimitResponseTooLarge,
      'The Live Search response is larger than this server allows.',
      {
        hint,
        details: { maxBytes: max },
        localDetails: true,
      },
    );
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > max) {
    discard(res);
    throw tooLarge();
  }
  if (!res.body) return new Uint8Array();
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      reader.cancel().catch(() => undefined);
      throw tooLarge();
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

async function readJsonPrefix(res: Response): Promise<unknown> {
  try {
    return JSON.parse(new TextDecoder().decode(await readCapped(res, ERROR_BODY_BYTES)));
  } catch {
    discard(res);
    return undefined;
  }
}

/** How a scope's headers look on the wire. Kept in one function so tests can assert the exact set. */
export async function scopeHeaders(scope: StoreScope, requestId: string): Promise<Record<string, string>> {
  const common = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'User-Agent': USER_AGENT,
    'X-Request-Id': requestId,
  };
  if (scope.api === 'optimizer') {
    // Public catalog views need no key (ADR-0013, to-verify). Policy names were validated when the scope was built;
    // they are the only header names that ever come from configuration.
    return {
      ...common,
      'AC-View-ID': scope.viewId,
      ...(scope.priceBookId === undefined ? {} : { 'AC-Price-Book-ID': scope.priceBookId }),
      ...Object.fromEntries(Object.entries(scope.policies ?? {}).map(([k, v]) => [`AC-Policy-${k}`, v])),
    };
  }
  return {
    ...common,
    'Magento-Environment-Id': scope.environmentId,
    'Magento-Website-Code': scope.websiteCode,
    'Magento-Store-Code': scope.storeCode,
    'Magento-Store-View-Code': scope.storeViewCode,
    'Magento-Customer-Group': await customerGroupHash(scope.customerGroup),
    ...(scope.apiKey === undefined ? {} : { 'X-Api-Key': scope.apiKey.reveal() }),
  };
}

function authError(status: number, scope: StoreScope): LbError {
  if (scope.api === 'optimizer') {
    return new LbError(
      ErrorCode.UpstreamForbidden,
      `Commerce Optimizer refused this request (HTTP ${status}). This server supports public catalog views only.`,
      {
        hint: 'The catalog view may be private (a private view needs a signed token, which is not supported) or the view id, tenant id or environment may be wrong. Run whoami.',
        details: { scope: scope.name, environment: scope.environment, status },
        localDetails: true,
      },
    );
  }
  return status === 401
    ? new LbError(ErrorCode.UpstreamAuth, 'Live Search refused the credentials for this scope (HTTP 401).', {
        hint: 'Check LB_API_KEY and LB_ENVIRONMENT_ID: the key must belong to the same Adobe project as the environment id. Run whoami.',
        details: { scope: scope.name, environment: scope.environment, status },
        localDetails: true,
      })
    : new LbError(ErrorCode.UpstreamForbidden, 'Live Search refused this request (HTTP 403).', {
        hint: `Production and sandbox keys only work with their own endpoint; this scope uses ${scope.environment}. Check LB_ENVIRONMENT and the key, then run whoami.`,
        details: { scope: scope.name, environment: scope.environment, status },
        localDetails: true,
      });
}

/** Maps the first GraphQL error of a response without data to an agent-actionable error. */
export function graphQLErrorToLbError(errors: readonly UpstreamMessage[]): LbError {
  const first = errors[0];
  if (!first) return new LbError(ErrorCode.UpstreamError, 'Live Search returned no data.');
  const details = { errors: errors.slice(0, 5) };
  if (/merchant registry/i.test(first.message)) {
    return new LbError(
      ErrorCode.UpstreamRejected,
      'Live Search does not know this environment id on the endpoint in use.',
      {
        hint: 'The environment id is not registered for this endpoint. Check LB_ENVIRONMENT (a production data space id only works with production, a sandbox id with sandbox), that LB_ENVIRONMENT_ID is the SaaS data space id, and that the store has synced to it. Run whoami.',
        details,
      },
    );
  }
  if (
    first.code === 'ValidationError' ||
    first.code === 'GRAPHQL_VALIDATION_FAILED' ||
    first.code === 'BAD_USER_INPUT'
  ) {
    return new LbError(
      ErrorCode.UpstreamRejected,
      'Live Search rejected the query (see the message in details).',
      {
        hint: 'An attribute, sort or filter value is probably not valid for this catalog. Run list_search_attributes to see what is filterable and sortable.',
        details,
      },
    );
  }
  return new LbError(ErrorCode.UpstreamError, 'Live Search returned an error (see the message in details).', {
    details,
  });
}

/**
 * What differs between the storefront and the admin API (ADR-0020): where a request goes, which headers it carries,
 * how its credential failures read and how a response body is judged. The retry loop, budget, limiter, cache, caps
 * and redirect policy are shared (`runQuery`).
 */
export interface Transport {
  /** Names the API in messages: "Live Search", "Live Search admin". */
  readonly service: string;
  readonly scopeName: string;
  /** The key of the credential's limiter. */
  readonly limiterId: string;
  readonly hints: {
    readonly timeout: string;
    readonly redirect: string;
    readonly status: string;
    /** For a response over the size limit, when asking for fewer rows does not help. */
    readonly tooLarge?: string;
  };
  cacheKey(
    ctx: ToolContext,
    document: GraphQLDocument<unknown, Record<string, unknown>, DocumentApi>,
    variables: Record<string, unknown>,
  ): Promise<string>;
  url(ctx: ToolContext): string;
  headers(ctx: ToolContext, requestId: string): Promise<Record<string, string>>;
  /** HTTP 401 or 403. */
  authError(status: number): LbError;
  /** A 4xx answer whose body carried GraphQL errors. */
  rejectedError(status: number, errors: readonly UpstreamMessage[]): LbError;
  /** A 2xx body to a result, or an error when it carries no usable data. */
  interpret<T>(body: unknown, attempts: number): QueryResult<T>;
}

/** JSON with object keys sorted, so equal variables give equal cache keys. */
function stableJson(value: unknown): string {
  return JSON.stringify(value, (_k, v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)))
      : v,
  );
}

/**
 * The response cache key: document, credential (id and key fingerprint), everything that scopes the answer, the
 * endpoint and the variables. Two scopes or two keys never share an entry (P2-15).
 */
async function cacheKey(
  ctx: ToolContext,
  scope: StoreScope,
  document: GraphQLDocument<unknown, Record<string, unknown>, DocumentApi>,
  variables: Record<string, unknown>,
): Promise<string> {
  const key =
    scope.api === 'optimizer' || scope.apiKey === undefined ? 'no-key' : await scope.apiKey.fingerprint();
  return [
    document.name,
    scope.credentialId,
    key,
    scopeFingerprint(scope),
    ctx.endpointOverride ?? '',
    stableJson(variables),
  ].join('\u0000');
}

/** Variables with their keys in a stable order, for cache keys (shared with the admin client). */
export { stableJson };

function storefrontTransport(scope: StoreScope): Transport {
  return {
    service: 'Live Search',
    scopeName: scope.name,
    limiterId: scope.credentialId,
    hints: {
      timeout: 'Try again, ask for fewer rows, or leave out facets.',
      redirect: 'Check LB_ENVIRONMENT and LB_API: the endpoint is chosen from them.',
      status: 'Run whoami to check the scope (environment id, store codes) this server uses.',
    },
    cacheKey: (ctx, document, variables) => cacheKey(ctx, scope, document, variables),
    url: (ctx) =>
      ctx.endpointOverride ??
      (scope.api === 'optimizer'
        ? optimizerEndpoint(scope.region, scope.environment, scope.tenantId)
        : endpointFor(scope.api, scope.environment)),
    headers: (_ctx, requestId) => scopeHeaders(scope, requestId),
    authError: (status) => authError(status, scope),
    rejectedError(status, errors) {
      const err = graphQLErrorToLbError(errors);
      return err.code === ErrorCode.UpstreamError
        ? new LbError(ErrorCode.UpstreamRejected, `Live Search rejected the request (HTTP ${status}).`, {
            hint: 'Check the arguments; run list_search_attributes for valid filter and sort attributes.',
            details: { status, errors: errors.slice(0, 5) },
          })
        : err;
    },
    interpret: interpret,
  };
}

/** The kind of a storefront-only guard: an admin document must never reach a storefront endpoint. */
function requireStorefrontDocument(document: { readonly api: DocumentApi; readonly name: string }): void {
  if (document.api !== 'storefront') {
    throw new LbError(ErrorCode.Internal, `Document ${document.name} is not a storefront document.`, {
      hint: 'Admin documents are sent with queryAdmin only (ADR-0020).',
    });
  }
}

/**
 * Reads the response cache without fetching: the stored result of an earlier identical call, or `undefined` when it is
 * cold, expired, the document is not cached or the host has no cache. Never makes a request and never spends budget
 * (argument completion uses it, P2-13).
 */
export async function peekCached<TData, TVars extends Record<string, unknown>>(
  ctx: ToolContext,
  scope: StoreScope,
  document: GraphQLDocument<TData, TVars>,
  variables: TVars,
): Promise<QueryResult<TData> | undefined> {
  requireStorefrontDocument(document);
  const cache = document.cache === 'none' ? undefined : ctx.services.responseCache;
  if (cache === undefined) return undefined;
  const hit = cache.get<QueryResult<TData>>(await cacheKey(ctx, scope, document, variables));
  return hit === undefined ? undefined : { ...hit.value, attempts: 0, cachedAgeMs: hit.ageMs };
}

/**
 * Sends one document for one scope. Retries only 429, 502, 503, 504 and network failures, at most 3 attempts with
 * full-jitter backoff, each attempt spending the call's budget (ADR-0009). Timeouts are not retried.
 */
export async function queryLiveSearch<TData, TVars extends Record<string, unknown>>(
  ctx: ToolContext,
  scope: StoreScope,
  document: GraphQLDocument<TData, TVars>,
  variables: TVars,
  options: ClientOptions = {},
): Promise<QueryResult<TData>> {
  requireStorefrontDocument(document);
  return runQuery(ctx, storefrontTransport(scope), document, variables, options);
}

/** `wait`, or LB_CANCELLED as soon as the call is stopped. */
async function untilStopped(wait: Promise<unknown>, stopped: AbortSignal | undefined): Promise<void> {
  const cancelled = () => new LbError(ErrorCode.Cancelled, 'The task was cancelled or ran out of time.');
  if (stopped === undefined) {
    await wait;
    return;
  }
  if (stopped.aborted) throw cancelled();
  let stop: () => void = () => undefined;
  try {
    await Promise.race([
      wait,
      new Promise<never>((_, reject) => {
        stop = () => reject(cancelled());
        stopped.addEventListener('abort', stop, { once: true });
      }),
    ]);
  } finally {
    stopped.removeEventListener('abort', stop);
  }
}

/**
 * The shared request engine: response cache, budget spend per attempt, the credential's limiter, retries with
 * backoff, the response cap and the redirect policy. The transport supplies what differs between the APIs.
 */
export async function runQuery<TData, TVars extends Record<string, unknown>>(
  ctx: ToolContext,
  transport: Transport,
  document: GraphQLDocument<TData, TVars, DocumentApi>,
  variables: TVars,
  options: ClientOptions = {},
): Promise<QueryResult<TData>> {
  const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  const sleep = options.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  const jitter = options.jitter ?? Math.random;
  const log = ctx.logger.child({ op: document.name, scope: transport.scopeName });
  const telemetry = ctx.telemetry ?? ctx.services.telemetry;
  /** One attempt inside its limiter slot, so a refusal by the limiter is not counted as a request. */
  const attempted = async (attempt: number): Promise<Attempt> => {
    const startMs = ctx.clock.now();
    const seen: { httpStatus?: number } = {};
    const record = (errorCode: string | undefined) =>
      telemetry?.upstream({
        operation: document.name,
        attempt,
        startMs,
        endMs: ctx.clock.now(),
        httpStatus: seen.httpStatus,
        errorCode,
        cacheHit: false,
      });
    try {
      const outcome = await attemptOnce(ctx, transport, document, variables, attempt, log, seen);
      record(outcome.kind === 'retry' ? outcome.error.code : undefined);
      return outcome;
    } catch (error) {
      record(isLbError(error) ? error.code : ErrorCode.Internal);
      throw error;
    }
  };
  const cache = document.cache === 'none' || options.cache === false ? undefined : ctx.services.responseCache;
  const key = cache === undefined ? undefined : await transport.cacheKey(ctx, document, variables);
  if (cache !== undefined && key !== undefined) {
    const hit = cache.get<QueryResult<TData>>(key);
    if (hit !== undefined) {
      ctx.budget.recordCacheHit(hit.ageMs);
      const at = ctx.clock.now();
      telemetry?.upstream({ operation: document.name, attempt: 0, startMs: at, endMs: at, cacheHit: true });
      log.debug('cache hit', { ageMs: hit.ageMs });
      return { ...hit.value, attempts: 0, cachedAgeMs: hit.ageMs };
    }
  }
  const limiter = ctx.services.limiters.for(transport.limiterId);
  let lastError: LbError | undefined;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    // Retries only happen within budget: when it runs out, report the upstream failure, not the budget.
    if (lastError && !ctx.budget.canSpend()) throw lastError;
    ctx.budget.spend(1, `${transport.service} ${document.name}`);
    const outcome = await limiter.run(() => attempted(attempt));
    if (outcome.kind === 'ok') {
      const result = transport.interpret<TData>(outcome.body, attempt);
      // A response with field errors or warnings may be partial: it is returned, never reused.
      if (
        cache !== undefined &&
        key !== undefined &&
        document.cache !== 'none' &&
        result.warnings.length === 0
      ) {
        cache.set(key, result, CACHE_TTL_MS[document.cache], outcome.bytes * HEAP_PER_WIRE_BYTE);
      }
      return result;
    }
    lastError = outcome.error;
    const exp = Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** (attempt - 1));
    const delay = Math.max(jitter() * exp, outcome.retryAfterMs ?? 0);
    if (attempt === maxAttempts || delay > MAX_RETRY_AFTER_MS) break;
    log.info('upstream retry', { attempt, code: outcome.error.code, delayMs: Math.round(delay) });
    await untilStopped(sleep(delay), ctx.stopped);
  }
  throw lastError ?? new LbError(ErrorCode.UpstreamUnavailable, `${transport.service} is unavailable.`);
}

async function attemptOnce(
  ctx: ToolContext,
  transport: Transport,
  document: GraphQLDocument<unknown, Record<string, unknown>, DocumentApi>,
  variables: Record<string, unknown>,
  attempt: number,
  log: Logger,
  seen: { httpStatus?: number },
): Promise<Attempt> {
  const { service } = transport;
  const timeoutMs = ctx.limits.requestTimeoutMs;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const started = ctx.clock.now();
  const url = transport.url(ctx);
  const fetch = noRedirects(ctx.services.fetch);
  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: await transport.headers(ctx, uuidV4(ctx.random)),
      body: JSON.stringify({ query: document.query, variables, operationName: document.name }),
      signal: controller.signal,
    });
  } catch (cause) {
    clearTimeout(timer);
    if (controller.signal.aborted) {
      throw new LbError(ErrorCode.UpstreamTimeout, `${service} did not answer within ${timeoutMs} ms.`, {
        hint: transport.hints.timeout,
        details: { timeoutMs },
        localDetails: true,
      });
    }
    if (cause instanceof LbError) throw cause;
    // The error name only: a runtime's message can quote a header value, and so the key (THREAT_MODEL T2).
    log.info('upstream network error', {
      attempt,
      error: cause instanceof Error ? cause.name : typeof cause,
    });
    return {
      kind: 'retry',
      error: new LbError(ErrorCode.UpstreamUnavailable, `Could not reach ${service}.`, {
        hint: 'Network problem between this server and Adobe. Try again shortly.',
      }),
      retryAfterMs: undefined,
    };
  }
  try {
    const { status } = res;
    seen.httpStatus = status;
    log.debug('upstream response', { attempt, status, ms: ctx.clock.now() - started });
    if (status >= 200 && status < 300) {
      const cap = Math.min(
        HARD_LIMITS.maxResponseBytes,
        Math.max(ctx.limits.maxResponseBytes, document.maxResponseBytes ?? 0),
      );
      const bytes = await readCapped(res, cap, transport.hints.tooLarge);
      try {
        return {
          kind: 'ok',
          body: JSON.parse(new TextDecoder().decode(bytes)),
          bytes: bytes.byteLength,
        };
      } catch {
        throw new LbError(ErrorCode.UpstreamError, `${service} returned an unreadable response.`);
      }
    }
    if (status >= 300 && status < 400) {
      discard(res);
      throw new LbError(
        ErrorCode.UpstreamError,
        `${service} answered with a redirect (HTTP ${status}); it was not followed.`,
        { hint: transport.hints.redirect },
      );
    }
    if (status === 401 || status === 403) {
      discard(res);
      throw transport.authError(status);
    }
    if (status === 429 || status === 502 || status === 503 || status === 504) {
      const after = retryAfterMs(res.headers.get('retry-after'), ctx.clock.now());
      discard(res);
      return {
        kind: 'retry',
        error:
          status === 429
            ? new LbError(ErrorCode.UpstreamRateLimited, `${service} is rate limiting requests (HTTP 429).`, {
                hint: 'Wait a little and try again, or make fewer calls in parallel.',
              })
            : new LbError(ErrorCode.UpstreamUnavailable, `${service} is unavailable (HTTP ${status}).`, {
                hint: 'Try again shortly.',
              }),
        retryAfterMs: after,
      };
    }
    // 400 and friends: GraphQL servers often answer a rejected query with 4xx and an `errors` body.
    const body = await readJsonPrefix(res);
    const errors = sanitizeMessages((body as Record<string, unknown> | undefined)?.['errors']);
    if (errors.length > 0) throw transport.rejectedError(status, errors);
    throw new LbError(ErrorCode.UpstreamError, `${service} answered HTTP ${status}.`, {
      hint: transport.hints.status,
      details: { status },
      localDetails: true,
    });
  } finally {
    clearTimeout(timer);
  }
}

function interpret<T>(body: unknown, attempts: number): QueryResult<T> {
  const obj = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const errors = sanitizeMessages(obj['errors']);
  const extensions = (
    obj['extensions'] && typeof obj['extensions'] === 'object' ? obj['extensions'] : {}
  ) as Record<string, unknown>;
  const completion = sanitizeMessages(extensions['valueCompletion']);
  const data = obj['data'];
  if (data === null || data === undefined || typeof data !== 'object') throw graphQLErrorToLbError(errors);
  return { data: data as T, warnings: [...errors, ...completion], attempts };
}
