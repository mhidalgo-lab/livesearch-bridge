// SPDX-License-Identifier: Apache-2.0
// What a host may observe about tool calls and upstream requests (ADR-0023). The records below are the whole interface:
// there is no free-form attribute and no message, so no argument, catalog text, key or upstream error text can reach
// an exporter. A host without telemetry leaves it unset, and nothing is recorded.

/** One upstream attempt, or one answer taken from the response cache. */
export interface UpstreamRecord {
  /** The name of the static GraphQL document (ADR-0007). */
  readonly operation: string;
  /** 1 for the first attempt; 0 for a cache hit. */
  readonly attempt: number;
  readonly startMs: number;
  readonly endMs: number;
  /** Absent when no answer arrived, and on a cache hit. */
  readonly httpStatus?: number | undefined;
  /** The LB_ code this attempt failed with. */
  readonly errorCode?: string | undefined;
  readonly cacheHit: boolean;
}

export interface CallRecord {
  readonly endMs: number;
  readonly errorCode: string | null;
  readonly upstreamRequests: number;
  readonly cacheHits: number;
  readonly budgetUsed: number;
  readonly budgetLimit: number;
  /** The call ran as an MCP task (ADR-0025). */
  readonly task?: boolean;
}

/** One tool call in progress. No method throws. */
export interface CallTelemetry {
  upstream(record: UpstreamRecord): void;
  end(record: CallRecord): void;
}

export interface Telemetry {
  call(tool: string, startMs: number): CallTelemetry;
  /** An upstream request made outside a tool call (a resource read, a change approved on the panel). */
  upstream(record: UpstreamRecord): void;
}
