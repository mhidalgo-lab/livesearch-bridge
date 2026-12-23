// SPDX-License-Identifier: Apache-2.0
// stdio mode: one MCP connection per process, one fresh context per tool call. stdout carries only MCP frames:
// logs go to stderr through the redacting logger.
import {
  AdminTokenCache,
  buildMcpServer,
  CORE_TOOLS,
  createBudget,
  createLogger,
  createOtlpTelemetry,
  defineTool,
  ErrorCode,
  type FetchLike,
  LbError,
  LimiterPool,
  type Logger,
  newRequestId,
  type OtlpTelemetry,
  outboundFetch,
  ResponseCache,
  ScopeSet,
  systemClock,
  type Telemetry,
  type ToolContext,
  type ToolDefinition,
  ToolRegistry,
  VERSION,
  type WriteHost,
  webCryptoRandom,
} from '@livesearch-bridge/core';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { z } from 'zod';
import { ConfigError, type LoadedConfig, type ServerConfig, writeSwitchWarning } from './config.ts';
import { LocalWrites, type StoreOpener } from './writes.ts';
import { openChangeStore } from './writes-store.ts';

export const SETUP_HINT =
  'Set LB_ENVIRONMENT_ID (the Live Search data space id) and LB_API_KEY (the storefront API key) in the env block of your MCP client, plus LB_STORE_CODE and LB_STORE_VIEW_CODE if your store does not use the defaults, then restart the server. See docs/guide/configuration.md.';

/** The only tool of an unconfigured server: it says what to set, naming what is missing (never a value). */
export function setupToolFor(missing: readonly string[] = []): ToolDefinition {
  const hint =
    missing.length === 0
      ? SETUP_HINT
      : `Missing: ${missing.join(', ')}. ${SETUP_HINT} In the Claude Code plugin, run /plugin, open livesearch-bridge and fill in its settings (environment id and API key), then restart.`;
  return defineTool({
    name: 'whoami',
    title: 'Check connection and scope',
    description:
      'Show which Live Search data space and store this server searches as. This server is not configured yet: the result explains which settings to add. Not paged.',
    kind: 'read',
    group: 'core',
    cost: 0,
    inputSchema: z.object({}),
    async handler() {
      throw new LbError(ErrorCode.ConfigMissing, 'livesearch-bridge is not configured yet.', { hint });
    },
  }) as unknown as ToolDefinition;
}

export const setupTool: ToolDefinition = setupToolFor();

function checkedRegistry(config: ServerConfig): ToolRegistry {
  const registry = new ToolRegistry();
  for (const tool of CORE_TOOLS) registry.register(tool);
  const valid = registry.list().map((t) => t.name);
  const unknown = (config.tools ?? []).filter((t) => !valid.includes(t));
  if (unknown.length > 0) {
    throw new ConfigError(
      `Unknown tool${unknown.length === 1 ? '' : 's'} in LB_TOOLS: ${unknown.join(', ')}. Valid tools: ${valid.join(', ')}.`,
    );
  }
  return registry;
}

/** `LB_WRITES=on` and a scope that allows writes; the writes group is checked by the registry selection. */
const writesAllowed = (config: ServerConfig): boolean =>
  config.writes?.enabled === true && new ScopeSet(config.scopes, config.defaultScope).hasWrites();

const selectionOf = (config: ServerConfig) => ({
  groups: config.groups,
  adminAvailable: new ScopeSet(config.scopes, config.defaultScope).hasAdmin(),
  writesAvailable: writesAllowed(config),
  ...(config.tools === undefined ? {} : { allowed: config.tools }),
});

/** The tools this configuration serves; an unknown name in LB_TOOLS fails startup and lists the valid ones. */
export function selectTools(config: ServerConfig): ToolDefinition[] {
  return checkedRegistry(config).select({ ...selectionOf(config), maxCost: config.limits.callBudget });
}

/** Tools the configuration selects that the call budget hides (their declared cost is above it), by name. */
export function hiddenTools(config: ServerConfig): string[] {
  return checkedRegistry(config)
    .hiddenByBudget({ ...selectionOf(config), maxCost: config.limits.callBudget })
    .map((t) => t.name);
}

/** Admin tools the configuration enables by group but cannot offer, because no scope has an admin credential. */
export function hiddenWithoutAdmin(config: ServerConfig): string[] {
  return checkedRegistry(config)
    .hiddenWithoutAdmin({ ...selectionOf(config), maxCost: config.limits.callBudget })
    .map((t) => t.name);
}

export interface Services {
  readonly fetch: FetchLike;
  readonly logger: Logger;
  /** The process's writes; built from the configuration when the caller does not hand one in. */
  readonly writes?: LocalWrites | undefined;
  readonly telemetry?: Telemetry | undefined;
}

/** Undefined when writes are off. Building it opens nothing. */
export function localWrites(
  config: ServerConfig,
  logger: Logger,
  open: StoreOpener = openChangeStore,
): LocalWrites | undefined {
  if (config.writes === undefined || !config.groups.includes('writes') || !writesAllowed(config))
    return undefined;
  return new LocalWrites({ dbPath: config.writes.dbPath, perHour: config.writes.perHour, logger, open });
}

/** A context factory: shared services for the process, a fresh budget and request id per call. */
export function contextFactory(config: ServerConfig, services: Services): () => ToolContext {
  const scopes = new ScopeSet(config.scopes, config.defaultScope);
  const hiddenByBudget = Object.freeze(hiddenTools(config));
  const noAdmin = Object.freeze(hiddenWithoutAdmin(config));
  const shared = {
    fetch: services.fetch,
    limiters: new LimiterPool(config.concurrency),
    ...(config.cache
      ? {
          responseCache: new ResponseCache({
            maxEntries: 500,
            // Estimated heap (four times the wire size): room for a few large category trees.
            maxBytes: 128 * 1024 * 1024,
            clock: systemClock,
          }),
        }
      : {}),
    // One per process: imported admin keys and signed tokens (ADR-0020). Holds no request data.
    adminTokens: new AdminTokenCache(),
    ...(services.telemetry === undefined ? {} : { telemetry: services.telemetry }),
  };
  const writes = services.writes ?? localWrites(config, services.logger);
  const hostFor = (requestId: string): { writes?: WriteHost } =>
    writes === undefined ? {} : { writes: writes.hostFor(requestId) };
  const build = (requestId: string): ToolContext => ({
    requestId,
    ...hostFor(requestId),
    clock: systemClock,
    random: webCryptoRandom,
    logger: services.logger,
    budget: createBudget(config.limits.callBudget),
    limits: config.limits,
    scopes,
    services: shared,
    grantedTools: [],
    hiddenByBudget,
    hiddenWithoutAdmin: noAdmin,
    ...(config.endpointOverride === undefined ? {} : { endpointOverride: config.endpointOverride }),
  });
  return () => build(newRequestId(webCryptoRandom));
}

export interface StdioHandle {
  close(): Promise<void>;
}

export function startStdio(
  config: LoadedConfig,
  options: { fetch?: FetchLike; logger?: Logger } = {},
): StdioHandle {
  const logger = options.logger ?? createLogger({ level: config.logLevel });
  if (config.kind === 'setup') {
    logger.warn('not configured: serving the setup tool only', { missing: config.missing, hint: SETUP_HINT });
    const ctx = contextFactory(
      {
        kind: 'ready',
        source: 'env',
        scopes: [
          {
            name: 'setup',
            environmentId: 'not-configured',
            environment: 'production',
            api: 'catalog-service',
            websiteCode: 'base',
            storeCode: 'main_website_store',
            storeViewCode: 'default',
            customerGroup: '0',
            credentialId: 'setup',
          },
        ],
        defaultScope: 'setup',
        cache: false,
        tools: undefined,
        groups: ['core'],
        limits: {
          defaultRows: 1,
          maxRows: 1,
          maxOutputRows: 1,
          maxResponseBytes: 65_536,
          requestTimeoutMs: 1_000,
          callBudget: 0,
        },
        concurrency: 1,
        logLevel: config.logLevel,
        endpointOverride: undefined,
      },
      { fetch: async () => new Response(null, { status: 503 }), logger },
    );
    return serveStdio(() => buildMcpServer({ tools: [setupToolFor(config.missing)], contextFor: ctx }));
  }
  const tools = selectTools(config);
  if (config.endpointOverride !== undefined) {
    logger.warn('LB_TEST_ENDPOINT is set: every request goes to a local test endpoint, not to Adobe');
  }
  logger.info('serving', {
    tools: tools.length,
    source: config.source,
    scopes: config.scopes.map((s) => s.name),
  });
  const warning = writeSwitchWarning(config);
  if (warning !== undefined) logger.warn(warning);
  const writes = localWrites(config, logger);
  const telemetry =
    config.otlp === undefined
      ? undefined
      : createOtlpTelemetry({
          settings: config.otlp,
          host: 'stdio',
          version: VERSION,
          clock: systemClock,
          random: webCryptoRandom,
          logger,
          fetch: outboundFetch,
          background: true,
        });
  const contextFor = contextFactory(config, {
    fetch: options.fetch ?? outboundFetch,
    logger,
    writes,
    telemetry,
  });
  const handle = serveStdio(() =>
    buildMcpServer({
      tools,
      contextFor,
      onToolCall: (e) => logger.info('tool call', { ...e }),
    }),
  );
  const stopFlushing = telemetry === undefined ? undefined : flushOnExit(telemetry);
  if (writes === undefined && telemetry === undefined) return handle;
  return {
    async close() {
      stopFlushing?.();
      await handle.close();
      await telemetry?.shutdown();
      await writes?.close();
    },
  };
}

/**
 * Sends what telemetry still holds when the process ends: stdin closed (nothing else keeps the process alive) or a
 * signal. Bounded by the exporter; the signal is then raised again, so the process ends as it would have.
 */
function flushOnExit(telemetry: OtlpTelemetry): () => void {
  const drained = (): void => void telemetry.shutdown();
  const signalled = (signal: NodeJS.Signals): void => {
    stop();
    void telemetry.shutdown().then(() => process.kill(process.pid, signal));
  };
  const stop = (): void => {
    process.off('beforeExit', drained);
    process.off('SIGINT', signalled);
    process.off('SIGTERM', signalled);
  };
  process.once('beforeExit', drained);
  process.once('SIGINT', signalled);
  process.once('SIGTERM', signalled);
  return stop;
}
