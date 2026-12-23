// SPDX-License-Identifier: Apache-2.0
// A fake OTLP/HTTP collector, as a fetch (`serveCollector` of the CLI tests puts it on a loopback port). It keeps
// every request and reads the JSON payloads back.
import type { FetchLike } from '../../src/outbound.ts';

export interface CollectorRequest {
  readonly url: string;
  readonly path: string;
  readonly headers: Record<string, string>;
  readonly body: string;
  readonly redirect?: string | undefined;
}

export interface OtlpAttribute {
  key: string;
  value: { stringValue?: string; intValue?: string; boolValue?: boolean };
}

export interface OtlpSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: number;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: OtlpAttribute[];
  status: { code?: number };
}

export interface OtlpLog {
  traceId: string;
  spanId: string;
  timeUnixNano: string;
  severityNumber: number;
  severityText: string;
  body: { stringValue: string };
  attributes: OtlpAttribute[];
}

export interface OtlpMetric {
  name: string;
  unit: string;
  sum?: { aggregationTemporality: number; isMonotonic: boolean; dataPoints: OtlpPoint[] };
  histogram?: { aggregationTemporality: number; dataPoints: OtlpPoint[] };
}

export interface OtlpPoint {
  attributes: OtlpAttribute[];
  startTimeUnixNano: string;
  timeUnixNano: string;
  asInt?: string;
  count?: string;
  sum?: number;
  bucketCounts?: string[];
  explicitBounds?: number[];
}

export const attributesOf = (list: readonly OtlpAttribute[]): Record<string, unknown> =>
  Object.fromEntries(
    list.map((a) => [a.key, a.value.stringValue ?? a.value.boolValue ?? Number(a.value.intValue)]),
  );

export class FakeCollector {
  readonly requests: CollectorRequest[] = [];
  /** The status every request is answered with. */
  status = 200;

  readonly fetch: FetchLike = async (url, init) => {
    this.requests.push({
      url,
      path: new URL(url).pathname,
      headers: Object.fromEntries(new Headers(init.headers)),
      body: String(init.body),
      redirect: init.redirect,
    });
    return new Response('{}', { status: this.status });
  };

  /** Everything received, as one string (for leak checks). */
  text(): string {
    return this.requests.map((r) => `${r.url}\n${r.body}`).join('\n');
  }

  #bodies<T>(path: string): T[] {
    return this.requests.filter((r) => r.path.endsWith(path)).map((r) => JSON.parse(r.body) as T);
  }

  spans(): OtlpSpan[] {
    return this.#bodies<{ resourceSpans: Array<{ scopeSpans: Array<{ spans: OtlpSpan[] }> }> }>(
      '/v1/traces',
    ).flatMap((b) => b.resourceSpans.flatMap((r) => r.scopeSpans.flatMap((s) => s.spans)));
  }

  logs(): OtlpLog[] {
    return this.#bodies<{ resourceLogs: Array<{ scopeLogs: Array<{ logRecords: OtlpLog[] }> }> }>(
      '/v1/logs',
    ).flatMap((b) => b.resourceLogs.flatMap((r) => r.scopeLogs.flatMap((s) => s.logRecords)));
  }

  metrics(): OtlpMetric[] {
    return this.#bodies<{ resourceMetrics: Array<{ scopeMetrics: Array<{ metrics: OtlpMetric[] }> }> }>(
      '/v1/metrics',
    ).flatMap((b) => b.resourceMetrics.flatMap((r) => r.scopeMetrics.flatMap((s) => s.metrics)));
  }

  /** The sum of a counter, or the number of observations of a histogram, over points with these attributes. */
  total(name: string, where: Record<string, unknown> = {}): number {
    let total = 0;
    for (const m of this.metrics()) {
      if (m.name !== name) continue;
      for (const p of (m.sum ?? m.histogram)?.dataPoints ?? []) {
        const attributes = attributesOf(p.attributes);
        if (Object.entries(where).every(([k, v]) => attributes[k] === v)) total += Number(p.asInt ?? p.count);
      }
    }
    return total;
  }

  /** Every attribute key of every resource, span, data point and log record. */
  attributeKeys(): Set<string> {
    const keys = new Set<string>();
    const walk = (value: unknown): void => {
      if (value === null || typeof value !== 'object') return;
      for (const [k, v] of Object.entries(value)) {
        if (k === 'attributes') for (const a of v as OtlpAttribute[]) keys.add(a.key);
        walk(v);
      }
    };
    for (const r of this.requests) walk(JSON.parse(r.body));
    return keys;
  }
}
