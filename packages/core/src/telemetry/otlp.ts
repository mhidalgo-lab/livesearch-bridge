// SPDX-License-Identifier: Apache-2.0
// A small OTLP/HTTP exporter with JSON encoding (ADR-0023), for Node and Workers. An instance belongs to a host and
// holds only the records listed in telemetry.ts: names from closed lists, numbers and times. Recording is synchronous
// and never throws; sending never delays a tool result, has a bounded queue and a timeout, and is never retried.
import type { Clock, Random } from '../context.ts';
import { ErrorCode, faultClass } from '../errors.ts';
import type { Logger } from '../logger.ts';
import { type FetchLike, noRedirects } from '../outbound.ts';
import { USER_AGENT } from '../version.ts';
import { type OtlpSettings, parseOtlpHeaders } from './settings.ts';
import type { CallRecord, CallTelemetry, Telemetry, UpstreamRecord } from './telemetry.ts';

export type TelemetryHost = 'stdio' | 'serve' | 'worker';

type AttributeKey =
  | 'error.type'
  | 'gen_ai.operation.name'
  | 'gen_ai.tool.name'
  | 'http.response.status_code'
  | 'lb.attempt'
  | 'lb.cache_hit'
  | 'lb.cache_hits'
  | 'lb.call_budget'
  | 'lb.fault'
  | 'lb.host'
  | 'lb.operation'
  | 'lb.signal'
  | 'lb.status'
  | 'lb.task'
  | 'lb.upstream_requests'
  | 'mcp.method.name'
  | 'service.instance.id'
  | 'service.name'
  | 'service.version';

/** Every attribute key this exporter can send, on a resource, a span, a metric point or a log record. */
export const TELEMETRY_ATTRIBUTES: readonly AttributeKey[] = Object.freeze([
  'error.type',
  'gen_ai.operation.name',
  'gen_ai.tool.name',
  'http.response.status_code',
  'lb.attempt',
  'lb.cache_hit',
  'lb.cache_hits',
  'lb.call_budget',
  'lb.fault',
  'lb.host',
  'lb.operation',
  'lb.signal',
  'lb.status',
  'lb.task',
  'lb.upstream_requests',
  'mcp.method.name',
  'service.instance.id',
  'service.name',
  'service.version',
]);
type Attributes = Partial<Record<AttributeKey, string | number | boolean>>;

export const OTLP_DEFAULTS: Readonly<
  Record<
    'maxQueue' | 'maxBatch' | 'intervalMs' | 'timeoutMs' | 'maxInFlight' | 'warnEveryMs' | 'shutdownMs',
    number
  >
> = Object.freeze({
  /** Spans, and log records, waiting to be sent. What arrives beyond this is dropped and counted. */
  maxQueue: 2_048,
  /** Most spans, or log records, of one request. */
  maxBatch: 512,
  intervalMs: 5_000,
  timeoutMs: 5_000,
  /** Background sends at once; a slow collector makes the queue fill, not the sockets. */
  maxInFlight: 2,
  warnEveryMs: 60_000,
  shutdownMs: 3_000,
});

/** Seconds. */
const DURATION_BOUNDS = [0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60];
/** Fraction of the call budget used. */
const RATIO_BOUNDS = [0.1, 0.25, 0.5, 0.75, 0.9, 0.99];
const DELTA = 1;
const SPAN_KIND = { internal: 1, server: 2, client: 3 } as const;
const STATUS_ERROR = 2;
const SEVERITY = { warn: 13, error: 17 } as const;

interface Metric {
  readonly description: string;
  readonly unit: string;
  readonly bounds?: readonly number[];
}

const METRICS = {
  'lb.tool.calls': { description: 'Tool calls', unit: '{call}' },
  'mcp.server.operation.duration': {
    description: 'Duration of a tool call',
    unit: 's',
    bounds: DURATION_BOUNDS,
  },
  'lb.tool.budget.ratio': {
    description: 'Share of the call budget a tool call used',
    unit: '1',
    bounds: RATIO_BOUNDS,
  },
  'lb.upstream.requests': { description: 'Upstream attempts', unit: '{request}' },
  'lb.upstream.duration': {
    description: 'Duration of an upstream attempt',
    unit: 's',
    bounds: DURATION_BOUNDS,
  },
  'lb.cache.hits': { description: 'Upstream answers taken from the response cache', unit: '{hit}' },
  'lb.telemetry.dropped': { description: 'Spans and log records that were not delivered', unit: '{item}' },
} satisfies Record<string, Metric>;

type MetricName = keyof typeof METRICS;

interface Point {
  readonly name: MetricName;
  readonly attributes: Attributes;
  count: number;
  sum: number;
  readonly buckets: number[];
}

type Signal = 'traces' | 'metrics' | 'logs';

export interface OtlpOptions {
  readonly settings: OtlpSettings;
  readonly host: TelemetryHost;
  readonly version: string;
  readonly clock: Clock;
  readonly random: Random;
  readonly logger: Logger;
  readonly fetch: FetchLike;
  /**
   * True (Node): the exporter sends on a timer and when a batch is full. False (Workers): nothing is sent until the
   * host calls `flush`, and no timer outlives that call.
   */
  readonly background: boolean;
  readonly maxQueue?: number;
  readonly maxBatch?: number;
  readonly intervalMs?: number;
  readonly timeoutMs?: number;
}

export interface OtlpTelemetry extends Telemetry {
  /** Sends one batch per signal of what is waiting now. Never rejects. */
  flush(): Promise<void>;
  /** Sends everything waiting, for at most `ms`; what is left after that is abandoned. Never rejects. */
  shutdown(ms?: number): Promise<void>;
}

const hex = (bytes: Uint8Array): string => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

/** Milliseconds since the epoch as the decimal string of nanoseconds OTLP JSON wants. */
const nanos = (ms: number): string => `${Math.max(0, Math.trunc(ms))}000000`;

/** A second guard behind the types: a string attribute is a short identifier of ours, never a sentence. */
const identifier = (value: string): string => (/^[A-Za-z0-9_./-]{1,64}$/.test(value) ? value : 'other');

const KNOWN_CODES: ReadonlySet<string> = new Set(Object.values(ErrorCode));
const code = (value: string): ErrorCode =>
  KNOWN_CODES.has(value) ? (value as ErrorCode) : ErrorCode.Internal;

function keyValues(attributes: Attributes): unknown[] {
  return Object.entries(attributes).map(([key, v]) => ({
    key,
    value:
      typeof v === 'string'
        ? { stringValue: identifier(v) }
        : typeof v === 'boolean'
          ? { boolValue: v }
          : { intValue: String(Math.trunc(v)) },
  }));
}

export function createOtlpTelemetry(options: OtlpOptions): OtlpTelemetry {
  const { settings, clock, random, logger, background } = options;
  const maxQueue = options.maxQueue ?? OTLP_DEFAULTS.maxQueue;
  const maxBatch = options.maxBatch ?? OTLP_DEFAULTS.maxBatch;
  const intervalMs = options.intervalMs ?? OTLP_DEFAULTS.intervalMs;
  const timeoutMs = options.timeoutMs ?? OTLP_DEFAULTS.timeoutMs;
  const fetch = noRedirects(options.fetch);

  const spans: unknown[] = [];
  const logs: unknown[] = [];
  let points = new Map<string, Point>();
  let windowStart = clock.now();
  const dropped: Record<'traces' | 'logs', number> = { traces: 0, logs: 0 };
  const inFlight = new Set<Promise<void>>();
  const controllers = new Set<AbortController>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let soon = false;
  let warnedAt: number | undefined;
  let instance: string | undefined;

  // Drawn on first use: a Worker may not generate random values outside a request.
  const resource = () => {
    instance ??= hex(random.bytes(8));
    return {
      attributes: keyValues({
        'service.name': 'livesearch-bridge',
        'service.version': options.version,
        'service.instance.id': instance,
        'lb.host': options.host,
      }),
    };
  };
  const scope = () => ({ name: 'livesearch-bridge', version: options.version });

  function record(name: MetricName, attributes: Attributes, value: number): void {
    const key = `${name} ${JSON.stringify(attributes)}`;
    const bounds = (METRICS[name] as Metric).bounds;
    let point = points.get(key);
    if (point === undefined) {
      point = {
        name,
        attributes,
        count: 0,
        sum: 0,
        buckets: bounds === undefined ? [] : new Array<number>(bounds.length + 1).fill(0),
      };
      points.set(key, point);
    }
    point.count++;
    point.sum += value;
    if (bounds !== undefined) {
      const i = bounds.findIndex((b) => value <= b);
      const at = i < 0 ? bounds.length : i;
      point.buckets[at] = (point.buckets[at] ?? 0) + 1;
    }
  }

  function enqueue(queue: unknown[], signal: 'traces' | 'logs', item: unknown): void {
    if (queue.length >= maxQueue) dropped[signal]++;
    else queue.push(item);
  }

  const encodeMetrics = (taken: Map<string, Point>, since: number, until: number, lost: typeof dropped) => {
    const byName = new Map<MetricName, Point[]>();
    for (const [signal, count] of Object.entries(lost)) {
      if (count === 0) continue;
      const attributes: Attributes = { 'lb.signal': signal };
      taken.set(`dropped ${signal}`, {
        name: 'lb.telemetry.dropped',
        attributes,
        count: 1,
        sum: count,
        buckets: [],
      });
    }
    for (const p of taken.values()) byName.set(p.name, [...(byName.get(p.name) ?? []), p]);
    const times = { startTimeUnixNano: nanos(since), timeUnixNano: nanos(until) };
    const metrics = [...byName].map(([name, list]) => {
      const { description, unit, bounds } = METRICS[name] as Metric;
      return {
        name,
        description,
        unit,
        ...(bounds === undefined
          ? {
              sum: {
                aggregationTemporality: DELTA,
                isMonotonic: true,
                dataPoints: list.map((p) => ({
                  attributes: keyValues(p.attributes),
                  ...times,
                  asInt: String(Math.trunc(p.sum)),
                })),
              },
            }
          : {
              histogram: {
                aggregationTemporality: DELTA,
                dataPoints: list.map((p) => ({
                  attributes: keyValues(p.attributes),
                  ...times,
                  count: String(p.count),
                  sum: p.sum,
                  bucketCounts: p.buckets.map(String),
                  explicitBounds: bounds,
                })),
              },
            }),
      };
    });
    return { resourceMetrics: [{ resource: resource(), scopeMetrics: [{ scope: scope(), metrics }] }] };
  };

  function warn(signal: Signal, reason: string): void {
    const now = clock.now();
    if (warnedAt !== undefined && now - warnedAt < OTLP_DEFAULTS.warnEveryMs) return;
    warnedAt = now;
    logger.warn('telemetry export failed', {
      signal,
      reason,
      droppedSpans: dropped.traces,
      droppedLogs: dropped.logs,
    });
  }

  /** One POST. True when the collector took it. The response body is never read. */
  async function post(signal: Signal, body: unknown): Promise<boolean> {
    const controller = new AbortController();
    controllers.add(controller);
    const limit = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(`${settings.endpoint}/v1/${signal}`, {
        method: 'POST',
        headers: {
          ...Object.fromEntries(parseOtlpHeaders(settings.headers?.reveal() ?? '') ?? []),
          'Content-Type': 'application/json',
          'User-Agent': USER_AGENT,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      res.body?.cancel().catch(() => undefined);
      if (res.status >= 200 && res.status < 300) return true;
      warn(signal, `HTTP ${res.status}`);
    } catch (error) {
      // The name only: a runtime's message can quote a header value (THREAT_MODEL T2).
      warn(signal, controller.signal.aborted ? 'timeout' : error instanceof Error ? error.name : 'unknown');
    } finally {
      clearTimeout(limit);
      controllers.delete(controller);
    }
    return false;
  }

  function send(): Promise<void> {
    const work: Promise<void>[] = [];
    if (spans.length > 0) {
      const batch = spans.splice(0, maxBatch);
      const body = {
        resourceSpans: [{ resource: resource(), scopeSpans: [{ scope: scope(), spans: batch }] }],
      };
      work.push(
        post('traces', body).then((ok) => {
          if (!ok) dropped.traces += batch.length;
        }),
      );
    }
    if (logs.length > 0) {
      const batch = logs.splice(0, maxBatch);
      const body = {
        resourceLogs: [{ resource: resource(), scopeLogs: [{ scope: scope(), logRecords: batch }] }],
      };
      work.push(
        post('logs', body).then((ok) => {
          if (!ok) dropped.logs += batch.length;
        }),
      );
    }
    if (points.size > 0) {
      const taken = points;
      const since = windowStart;
      // Taken now, so two sends in flight never report the same drops; given back when this one is refused.
      const lost = { ...dropped };
      dropped.traces = 0;
      dropped.logs = 0;
      points = new Map();
      windowStart = clock.now();
      work.push(
        post('metrics', encodeMetrics(taken, since, windowStart, lost)).then((ok) => {
          // Delta points that were not taken are gone; the drop counts are reported again.
          if (!ok) {
            dropped.traces += lost.traces;
            dropped.logs += lost.logs;
          }
        }),
      );
    }
    if (work.length === 0) return Promise.resolve();
    const all: Promise<void> = Promise.all(work).then(
      () => undefined,
      () => undefined,
    );
    inFlight.add(all);
    void all.then(() => inFlight.delete(all));
    return all;
  }

  const flush = (): Promise<void> => {
    try {
      return send();
    } catch {
      return Promise.resolve();
    }
  };

  const waiting = () => spans.length + logs.length + points.size > 0;

  function arm(delayMs: number): void {
    timer = setTimeout(() => {
      timer = undefined;
      soon = false;
      if (inFlight.size < OTLP_DEFAULTS.maxInFlight) void flush();
      if (waiting()) arm(intervalMs);
    }, delayMs);
    // Node: the timer alone must not keep the process alive; shutdown sends what is left.
    (timer as unknown as { unref?: () => void }).unref?.();
  }

  function schedule(): void {
    if (!background) return;
    const full = spans.length >= maxBatch || logs.length >= maxBatch;
    if (full && !soon && inFlight.size < OTLP_DEFAULTS.maxInFlight) {
      // Still after the current task: encoding a batch never sits between a tool and its result.
      clearTimeout(timer);
      soon = true;
      arm(0);
    } else if (timer === undefined) arm(intervalMs);
  }

  /** Recording never throws into a tool call. */
  const safely = (fn: () => void): void => {
    try {
      fn();
      schedule();
    } catch {
      // Telemetry is best effort.
    }
  };

  function upstream(r: UpstreamRecord, parent?: { traceId: string; spanId: string }): void {
    safely(() => {
      const operation = identifier(r.operation);
      const error = r.errorCode === undefined ? undefined : code(r.errorCode);
      const outcome: Attributes = {
        ...(r.httpStatus === undefined ? {} : { 'http.response.status_code': r.httpStatus }),
        ...(error === undefined ? {} : { 'error.type': error }),
      };
      if (r.cacheHit) record('lb.cache.hits', { 'lb.operation': operation }, 1);
      else {
        const attributes: Attributes = { 'lb.operation': operation, ...outcome };
        record('lb.upstream.requests', attributes, 1);
        record('lb.upstream.duration', attributes, Math.max(0, r.endMs - r.startMs) / 1000);
      }
      enqueue(spans, 'traces', {
        traceId: parent?.traceId ?? hex(random.bytes(16)),
        spanId: hex(random.bytes(8)),
        ...(parent === undefined ? {} : { parentSpanId: parent.spanId }),
        name: `upstream ${operation}`,
        kind: r.cacheHit ? SPAN_KIND.internal : SPAN_KIND.client,
        startTimeUnixNano: nanos(r.startMs),
        endTimeUnixNano: nanos(r.endMs),
        attributes: keyValues({
          'lb.operation': operation,
          'lb.cache_hit': r.cacheHit,
          ...(r.cacheHit ? {} : { 'lb.attempt': r.attempt }),
          ...outcome,
        }),
        status: error === undefined ? {} : { code: STATUS_ERROR },
      });
    });
  }

  function call(name: string, startMs: number): CallTelemetry {
    let ids: { traceId: string; spanId: string } | undefined;
    try {
      ids = { traceId: hex(random.bytes(16)), spanId: hex(random.bytes(8)) };
    } catch {
      ids = undefined;
    }
    const tool = identifier(name);
    return {
      upstream: (r) => upstream(r, ids),
      end: (r: CallRecord) =>
        safely(() => {
          if (ids === undefined) return;
          const error = r.errorCode === null ? undefined : code(r.errorCode);
          const attributes: Attributes = {
            'gen_ai.tool.name': tool,
            'lb.status': error === undefined ? 'ok' : 'error',
            ...(error === undefined ? {} : { 'error.type': error }),
          };
          record('lb.tool.calls', attributes, 1);
          record('mcp.server.operation.duration', attributes, Math.max(0, r.endMs - startMs) / 1000);
          if (r.budgetLimit > 0)
            record('lb.tool.budget.ratio', { 'gen_ai.tool.name': tool }, r.budgetUsed / r.budgetLimit);
          enqueue(spans, 'traces', {
            ...ids,
            name: `tools/call ${tool}`,
            kind: SPAN_KIND.server,
            startTimeUnixNano: nanos(startMs),
            endTimeUnixNano: nanos(r.endMs),
            attributes: keyValues({
              'mcp.method.name': 'tools/call',
              'gen_ai.operation.name': 'execute_tool',
              ...attributes,
              'lb.upstream_requests': r.upstreamRequests,
              'lb.cache_hits': r.cacheHits,
              'lb.call_budget': r.budgetLimit,
              ...(r.task === true ? { 'lb.task': true } : {}),
            }),
            status: error === undefined ? {} : { code: STATUS_ERROR },
          });
          if (error === undefined) return;
          const fault = faultClass(error);
          const level = fault === 'caller' ? 'warn' : 'error';
          enqueue(logs, 'logs', {
            timeUnixNano: nanos(r.endMs),
            observedTimeUnixNano: nanos(r.endMs),
            severityNumber: SEVERITY[level],
            severityText: level.toUpperCase(),
            body: { stringValue: 'tool call failed' },
            attributes: keyValues({ 'gen_ai.tool.name': tool, 'error.type': error, 'lb.fault': fault }),
            ...ids,
          });
        }),
    };
  }

  return {
    call,
    upstream: (r) => upstream(r),
    flush,
    async shutdown(ms: number = OTLP_DEFAULTS.shutdownMs) {
      clearTimeout(timer);
      timer = undefined;
      let limit: ReturnType<typeof setTimeout> | undefined;
      let over = false;
      const deadline = new Promise<void>((resolve) => {
        limit = setTimeout(() => {
          over = true;
          resolve();
        }, ms);
      });
      const drain = async (): Promise<void> => {
        while (!over && (spans.length > 0 || logs.length > 0 || points.size > 0)) await flush();
        await Promise.all(inFlight);
      };
      await Promise.race([drain(), deadline]);
      clearTimeout(limit);
      if (over) for (const c of controllers) c.abort();
    },
  };
}
