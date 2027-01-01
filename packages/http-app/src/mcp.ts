// SPDX-License-Identifier: Apache-2.0
// `POST /mcp/{workspace}` (P3-06): stateless Streamable HTTP over the SDK's `createMcpHandler`, both protocol eras.
// The per-request state (who, which workspace, which scopes) travels to the server factory inside `authInfo.extra`,
// so nothing about a request lives at module level (hard rule 3).
import {
  buildScopes,
  type EffectiveAccess,
  resolveAccess,
  ScopeBuildError,
  UNTRUSTED_ISSUER_WITHHOLDS,
} from '@livesearch-bridge/auth';
import {
  buildMcpServer,
  isScopeName,
  type MonitorHost,
  type ResourceReadEvent,
  ScopeSet,
  type TaskBackend,
  type ToolCallEvent,
  type ToolDefinition,
  type WriteHost,
} from '@livesearch-bridge/core';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { Hono } from 'hono';
import { utcDay } from './audit.ts';
import { type SharedMcpServices, toolContext, writeHost } from './call-context.ts';
import type { AppDeps } from './deps.ts';
import { MAX_BODY_BYTES } from './deps.ts';
import type { AppEnv, Principal } from './env.ts';
import { httpError } from './http.ts';
import { monitorHost } from './monitors/host.ts';
import { parsePassThrough } from './passthrough.ts';
import { requestTasks } from './tasks.ts';
import { type CountingLimiterSource, createRequestBudget, tenantLimiters, usageCounts } from './tenant.ts';

export type { SharedMcpServices } from './call-context.ts';

/** What one request carries from the route to the server factory. */
interface RequestState {
  readonly requestId: string;
  readonly userId: string;
  /** The device token of the request, or null for an OAuth access token. */
  readonly tokenId: string | null;
  /** The OAuth connection of the request (ADR-0019), or null for a device token. */
  readonly connectionId: string | null;
  readonly access: EffectiveAccess;
  readonly scopes: ScopeSet;
  /** The tools this request offers: the access's tools, minus admin tools when no built scope has an admin credential. */
  readonly tools: readonly ToolDefinition[];
  /** Admin tools hidden because no scope has a usable admin credential (ADR-0020); our own names, for `whoami`. */
  readonly hiddenWithoutAdmin: readonly string[];
  /** Set when the caller may write (ADR-0021). */
  readonly writes: WriteHost | undefined;
  /** The monitors the caller may read (ADR-0022). */
  readonly monitors: MonitorHost | undefined;
  /** The change this request stored, for the audit row of the proposal (one proposing call per request). */
  readonly proposed: { changeId: string | null };
  /** Scope names the call could touch (our own labels). */
  readonly scopeNames: readonly string[];
  readonly keyFingerprint: string | null;
  readonly limiters: CountingLimiterSource;
  /** Tool name to the declared argument names the caller sent (values are never read here). */
  readonly argNames: ReadonlyMap<string, readonly string[]>;
  readonly usedToday: number;
  readonly grantUsedToday: number;
  readonly pending: Promise<void>[];
  /** The tools this request calls when it holds nothing but `tools/call` messages: only those are registered. */
  readonly callOnly: ReadonlySet<string> | undefined;
  /** The body holds a `completion/complete` request: only then are the prompt arguments built with completion. */
  readonly completion: boolean;
  /** Set when this request may create or read tasks (ADR-0025). */
  tasks?: TaskBackend;
  /** The body is one `tasks/*` message: nothing else needs to be registered. */
  readonly bare: boolean;
}

/** Most JSON-RPC messages one HTTP request may carry (ADR-0015). */
export const MAX_BATCH_MESSAGES = 10;

const STATE_KEY = 'livesearch-bridge/request';

/** The `tools/call` messages of a JSON-RPC body (one message or a batch): tool name and argument names. */
function toolCalls(body: unknown): Array<{ tool: string; names: string[] }> {
  const messages = Array.isArray(body) ? body : [body];
  const out: Array<{ tool: string; names: string[] }> = [];
  for (const m of messages) {
    if (m === null || typeof m !== 'object') continue;
    const msg = m as { method?: unknown; params?: unknown };
    if (msg.method !== 'tools/call' || msg.params === null || typeof msg.params !== 'object') continue;
    const params = msg.params as { name?: unknown; arguments?: unknown };
    if (typeof params.name !== 'string') continue;
    const args = params.arguments;
    out.push({
      tool: params.name,
      names:
        args !== null && typeof args === 'object' && !Array.isArray(args)
          ? Object.keys(args as Record<string, unknown>)
          : [],
    });
  }
  return out;
}

/** True when the body is one `tools/call` message or a batch of nothing else (so no prompt, resource or listing is needed). */
function onlyToolCalls(body: unknown, calls: readonly unknown[]): boolean {
  const count = Array.isArray(body) ? body.length : 1;
  return calls.length > 0 && calls.length === count;
}

/** Messages of a body that can reach the upstream: each is one unit of the rate limit. */
const BILLED_METHODS: ReadonlySet<unknown> = new Set(['tools/call', 'resources/read', 'completion/complete']);
function billedMessages(body: unknown): number {
  return (Array.isArray(body) ? body : [body]).filter(
    (m) => m !== null && typeof m === 'object' && BILLED_METHODS.has((m as { method?: unknown }).method),
  ).length;
}

function asksForCompletion(body: unknown): boolean {
  return (Array.isArray(body) ? body : [body]).some(
    (m) =>
      m !== null && typeof m === 'object' && (m as { method?: unknown }).method === 'completion/complete',
  );
}

/** True for one `tasks/get`, `tasks/update` or `tasks/cancel` message. */
function asksForTask(body: unknown): boolean {
  const method = (body as { method?: unknown } | null)?.method;
  return typeof method === 'string' && method.startsWith('tasks/');
}

/** The groups this credential never carries, whatever the grant says (ADR-0021). */
function withheldGroups(principal: Exclude<Principal, { via: 'session' }>): readonly string[] {
  if (principal.via === 'token') return principal.issuerTrusted ? [] : UNTRUSTED_ISSUER_WITHHOLDS;
  const { writesConsent, adminWithheld } = principal.connection;
  return [...((writesConsent ?? 0) === 0 ? ['writes'] : []), ...(adminWithheld === true ? ['admin'] : [])];
}

/** Only names the tool declares are recorded: the audit log never holds a caller-chosen string. */
function declaredNames(tool: ToolDefinition | undefined, names: readonly string[]): string[] {
  if (tool === undefined) return [];
  const declared = new Set(Object.keys(tool.inputSchema.shape));
  return [...new Set(names.filter((n) => declared.has(n)))].sort();
}

export function mcpRoutes(
  deps: AppDeps,
  shared: SharedMcpServices,
  /** The 401 challenge of a refused OAuth token (ADR-0019); unset while OAuth is off. */
  challenge?: (path: string) => string,
): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();
  /** Tasks running in this process (ids and abort handles only). */
  const running = new Map<string, AbortController>();

  /** One audit row and the daily call counter for a finished call or read. Failures are logged, never fatal. */
  const record = (
    state: RequestState,
    event: Pick<ToolCallEvent, 'status' | 'errorCode' | 'durationMs' | 'upstreamRequests'>,
    what: {
      readonly name: string;
      readonly scopes: readonly string[];
      readonly target: string | null;
      readonly argNames: readonly string[];
    },
  ): void => {
    const write = async (): Promise<void> => {
      try {
        const at = deps.clock.now();
        // One database query for the audit row and the day's counters (one D1 batch). With a quota the attempts were
        // counted one by one when they were admitted; without one they are counted here, once per call.
        await deps.storage.recordToolCall(
          {
            at,
            requestId: state.requestId,
            userId: state.userId,
            tokenId: state.tokenId,
            connectionId: state.connectionId,
            workspaceId: state.access.workspace.id,
            action: 'tool',
            ...what,
            upstreamRequests: event.upstreamRequests,
            durationMs: event.durationMs,
            outcome: event.status === 'ok' ? 'ok' : (event.errorCode ?? 'LB_INTERNAL'),
            keyFingerprint: state.keyFingerprint,
          },
          {
            workspaceId: state.access.workspace.id,
            day: utcDay(at),
            calls: 1,
            ...usageCounts(state.access, event.upstreamRequests),
          },
        );
      } catch (error) {
        deps.logger.error('audit write failed', {
          requestId: state.requestId,
          error: error instanceof Error ? error.name : typeof error,
        });
      }
    };
    state.pending.push(write());
  };

  const observe = (state: RequestState, event: ToolCallEvent): void => {
    const tool = state.tools.find((t) => t.name === event.tool);
    record(state, event, {
      name: event.tool,
      scopes: state.scopeNames,
      target: tool !== undefined && tool.kind !== 'read' ? state.proposed.changeId : null,
      argNames: declaredNames(tool, state.argNames.get(event.tool) ?? []),
    });
  };

  /** A resource read is recorded like a call, under our own name for the resource: never the URI the caller sent. */
  const observeRead = (state: RequestState, event: ResourceReadEvent): void =>
    record(state, event, {
      name: `resource.${event.resource}`,
      // A pass-through scope has no stored name: `scopeNames` says so.
      scopes:
        event.scope === undefined || state.access.mode === 'pass-through' ? state.scopeNames : [event.scope],
      target: null,
      argNames: [],
    });

  const handler = createMcpHandler(
    (context) => {
      const state = context.authInfo?.extra?.[STATE_KEY] as RequestState | undefined;
      if (state === undefined) throw new Error('MCP request without access state');
      return buildMcpServer({
        tools: state.tools,
        contextFor: () => toolContext(deps, shared, state),
        onToolCall: (event) => observe(state, event),
        onResourceRead: (event) => observeRead(state, event),
        ...(state.callOnly === undefined ? {} : { callOnly: state.callOnly }),
        completion: state.completion,
        tasks: state.tasks,
        apps: deps.apps === true,
        bare: state.bare,
      });
    },
    {
      legacy: 'stateless',
      // No tool sends mid-call notifications, so every answer is one JSON body, complete when `fetch` resolves.
      responseMode: 'auto',
      maxRequestBodySize: MAX_BODY_BYTES,
      onerror: (error) => deps.logger.warn('mcp handler error', { error: error.name }),
    },
  );

  routes.post('/:workspace', async (c) => {
    const principal = c.get('principal');
    // Sessions never reach `/mcp/*` (the bearer middleware is the only one there); this keeps the types honest.
    if (principal.via === 'session') return httpError(c, 401, 'unauthorized', 'Authentication required.');
    const { user } = principal;
    const tokenId = principal.via === 'token' ? principal.token.id : null;
    const connection = principal.via === 'oauth' ? principal.connection : null;
    const requestId = c.get('requestId');
    const now = deps.clock.now();

    // Every request costs one unit; a batch with several messages that can reach the upstream (calls, resource reads,
    // completions) is charged one unit each, once the body is read (below). Both buckets are debited together or not at all. An OAuth connection
    // has its own bucket, as a device token has.
    const rateKeys = [
      connection === null ? `token:${tokenId}` : `connection:${connection.id}`,
      `user:${user.id}`,
    ];
    const refused = (retryAfterSeconds: number) =>
      httpError(c, 429, 'rate_limited', 'Too many requests for this token or user. Try again shortly.', {
        'Retry-After': String(retryAfterSeconds),
      });
    const first = await deps.rateLimiter.takeAll(rateKeys, 1, now);
    if (!first.ok) return refused(first.retryAfterSeconds);

    const contentType = c.req.header('content-type') ?? '';
    if (!/^application\/json\s*(;|$)/i.test(contentType)) {
      return httpError(c, 415, 'unsupported_media_type', 'The request body must be application/json.');
    }
    const text = await c.req.text();
    let body: unknown;
    let parsedOk = true;
    try {
      body = JSON.parse(text);
    } catch {
      parsedOk = false;
    }
    if (Array.isArray(body) && body.length > MAX_BATCH_MESSAGES) {
      return httpError(
        c,
        400,
        'LB_INPUT_INVALID',
        `A batch may hold at most ${MAX_BATCH_MESSAGES} messages; send the rest in another request.`,
      );
    }
    const calls = parsedOk ? toolCalls(body) : [];
    const billed = parsedOk ? billedMessages(body) : 0;
    if (billed > 1) {
      const more = await deps.rateLimiter.takeAll(rateKeys, billed - 1, now);
      if (!more.ok) return refused(more.retryAfterSeconds);
    }
    const name = c.req.param('workspace');
    const resolved = isScopeName(name)
      ? resolveAccess(await deps.storage.loadAccess(user.id, name), {
          now,
          tools: deps.tools,
          withhold: withheldGroups(principal),
          // Tools whose declared cost is above what one HTTP request may spend could never finish: hidden, not offered.
          hardCallBudget: Math.min(deps.limits.callBudget, deps.requestBudget ?? Number.POSITIVE_INFINITY),
          monitors: deps.monitors,
        })
      : ({ ok: false } as const);
    // An OAuth token is bound to the workspace of its connection (ADR-0019, P6-02): on any other workspace it is
    // refused like an invalid token. On its own workspace, when the person no longer reaches it (grant removed,
    // workspace disabled), the token is valid but useless: 403, so the client does not refresh and retry in a loop. Only
    // a token bound to this very workspace ever sees that 403, so it says nothing about other workspaces.
    if (connection !== null && (!resolved.ok || resolved.access.workspace.id !== connection.workspaceId)) {
      if (!resolved.ok) {
        const own = await deps.storage.getWorkspace(connection.workspaceId);
        if (own !== undefined && own.name === name)
          return httpError(c, 403, 'insufficient_scope', 'You no longer have access to this workspace.');
      }
      return httpError(c, 401, 'unauthorized', 'Authentication required.', {
        'WWW-Authenticate': challenge?.(new URL(c.req.url).pathname) ?? 'Bearer error="invalid_token"',
      });
    }
    if (!resolved.ok) return httpError(c, 404, 'LB_NOT_FOUND', 'Workspace not found.');
    const { access } = resolved;

    let scopes: ScopeSet;
    let scopeNames: string[];
    let keyFingerprint: string | null = null;
    if (access.mode === 'pass-through') {
      const parsed = await parsePassThrough(c.req.raw.headers);
      if (!parsed.ok) return httpError(c, 400, 'LB_INPUT_INVALID', parsed.message);
      scopes = new ScopeSet([parsed.scope], parsed.scope.name);
      scopeNames = ['pass-through'];
      keyFingerprint = parsed.fingerprint;
    } else {
      try {
        scopes = await buildScopes(access, deps.ring, {
          // A member's own scope that cannot be served is left out, not fatal: it is theirs alone.
          onSkippedPersonal: (_name, reason) =>
            deps.logger.warn('personal scope skipped', {
              requestId,
              workspace: access.workspace.name,
              reason,
            }),
          // An admin credential that cannot be used leaves its scope without admin tools, not the workspace down.
          onSkippedAdmin: (scope, reason) =>
            deps.logger.warn('admin credential skipped', {
              requestId,
              workspace: access.workspace.name,
              scope,
              reason,
            }),
        });
      } catch (error) {
        deps.logger.error('workspace cannot be served', {
          requestId,
          workspace: access.workspace.name,
          error: error instanceof Error ? error.name : typeof error,
          ...(error instanceof ScopeBuildError ? { scope: error.scopeName } : {}),
        });
        return httpError(
          c,
          500,
          'LB_INTERNAL',
          `This workspace cannot be served right now. Reference: ${requestId}.`,
        );
      }
      scopeNames = scopes.names();
    }

    const argNames = new Map<string, string[]>();
    for (const call of calls) argNames.set(call.tool, [...(argNames.get(call.tool) ?? []), ...call.names]);
    // `whoami` reports today's use; every other tool ignores it, so the query is made only when it is asked for.
    const today = calls.some((x) => x.tool === 'whoami')
      ? await deps.storage.getUsageToday(access.workspace.id, user.id, utcDay(now))
      : { workspace: 0, grant: 0 };

    // Admin tools need a built scope with a usable admin credential (the resolver judged the stored rows only), and
    // write tools one that also allows writes.
    const withAdmin = scopes.hasAdmin();
    const withWrites = access.writesAvailable && scopes.hasWrites();
    const tools = access.tools.filter(
      (t) => (withAdmin || t.group !== 'admin') && (withWrites || t.group !== 'writes'),
    );
    // One proposing call per HTTP request (ADR-0021): each stores a change and may ask a person, and a batch of them
    // would multiply the database queries of one request (ADR-0016).
    const writing = calls.filter((x) => tools.some((t) => t.name === x.tool && t.kind !== 'read'));
    if (writing.length > 1) {
      return httpError(
        c,
        400,
        'LB_INPUT_INVALID',
        'A batch may hold at most one call that changes something; send the others in separate requests.',
      );
    }
    const host =
      withWrites && access.groups.includes('writes')
        ? writeHost(
            deps,
            access,
            {
              requestId,
              userId: user.id,
              tokenId,
              connectionId: connection?.id ?? null,
              sessionId: null,
            },
            // A connected app approves by itself only when the person consented to that.
            connection === null || connection.writesConsent === 2,
          )
        : undefined;
    const proposed: RequestState['proposed'] = { changeId: null };
    const writes: WriteHost | undefined = host && {
      ...host,
      store: {
        ...host.store,
        create: async (change, maxPending) => {
          const outcome = await host.store.create(change, maxPending);
          if (outcome === 'ok') proposed.changeId = change.id;
          return outcome;
        },
      },
    };
    const hiddenWithoutAdmin = withAdmin
      ? access.hiddenWithoutAdmin
      : [
          ...new Set([
            ...access.hiddenWithoutAdmin,
            ...access.tools.filter((t) => t.group === 'admin').map((t) => t.name),
          ]),
        ].sort();

    const state: RequestState = {
      requestId,
      userId: user.id,
      tokenId,
      connectionId: connection?.id ?? null,
      access,
      scopes,
      tools,
      hiddenWithoutAdmin,
      writes,
      monitors:
        deps.monitors === true && access.mode === 'stored'
          ? monitorHost(deps.storage, access.workspace.id, new Set(access.scopes.map((s) => s.scope.id)))
          : undefined,
      proposed,
      scopeNames,
      keyFingerprint,
      limiters: tenantLimiters({
        pool: shared.pool,
        rate: deps.rateLimiter,
        storage: deps.storage,
        clock: deps.clock,
        workspace: access.workspace,
        grant: { userId: user.id, dailyQuota: access.grantDailyQuota },
        ...(deps.requestBudget === undefined
          ? {}
          : { requestBudget: createRequestBudget(deps.requestBudget) }),
        ...(access.mode === 'pass-through' ? { passThroughUserId: user.id } : { memberUserId: user.id }),
      }),
      argNames,
      usedToday: today.workspace,
      grantUsedToday: today.grant,
      pending: [],
      // An unreadable body is built in full; the SDK then answers the parse error as before.
      completion: !parsedOk || asksForCompletion(body),
      callOnly: parsedOk && onlyToolCalls(body, calls) ? new Set(calls.map((x) => x.tool)) : undefined,
      bare: parsedOk && deps.tasks !== undefined && asksForTask(body),
    };

    // Tasks need one message per request (the current protocol has no batches) and a host that can keep working.
    const defer = parsedOk && !Array.isArray(body) ? deps.tasks?.defer(c) : undefined;
    if (defer !== undefined) {
      state.tasks = requestTasks({
        storage: deps.storage,
        clock: deps.clock,
        random: deps.random,
        logger: deps.logger,
        userId: user.id,
        workspaceId: access.workspace.id,
        principal: JSON.stringify([
          user.id,
          access.workspace.id,
          connection === null ? `token:${tokenId}` : `connection:${connection.id}`,
          keyFingerprint,
        ]),
        tools: new Set(tools.map((t) => t.name)),
        scopes,
        running,
        maxRunMs: deps.tasks?.maxRunMs,
        stop: deps.tasks?.stop,
        defer: (work) =>
          defer(
            work.then(async () => {
              // The audit row and counters of the finished call, then whatever the host sends.
              await Promise.allSettled(state.pending);
              await deps.tasks?.afterTask?.().catch(() => undefined);
            }),
          ),
      });
    }

    const request = new Request(c.req.url, { method: 'POST', headers: c.req.raw.headers, body: text });
    const response = await handler.fetch(request, {
      authInfo: { token: '', clientId: user.id, scopes: [], extra: { [STATE_KEY]: state } },
      ...(parsedOk ? { parsedBody: body } : {}),
    });
    await Promise.allSettled(state.pending);
    return response;
  });

  routes.all('/:workspace', (c) => httpError(c, 405, 'method_not_allowed', 'Use POST.', { Allow: 'POST' }));
  return routes;
}
