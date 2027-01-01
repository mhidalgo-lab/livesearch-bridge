// SPDX-License-Identifier: Apache-2.0
// Search quality monitors (ADR-0022) as a tool sees them. The host that has monitors implements `MonitorHost` for one
// caller: it returns only the monitors of the caller's workspace whose scope the caller reaches. Every string in these
// records was typed by a person or comes from the catalog, so tools put them in the envelope (ADR-0008).

export type MonitorInterval = '1h' | '6h' | '12h' | '24h' | '7d';

export type MonitorRule = 'min_results' | 'expected_sku' | 'count_change';

/** One condition that is broken, or that changed in a run. `query` is the index of the query in the monitor. */
export interface MonitorFinding {
  readonly query: number;
  readonly rule: MonitorRule;
  /** For `expected_sku`: the configured SKU. */
  readonly sku?: string;
}

export interface MonitorTransition extends MonitorFinding {
  readonly state: 'regressed' | 'recovered';
}

/**
 * `ok`: every query was checked and no rule is broken. `regressed`: a rule is broken. `partial`: some queries could not
 * be checked, the others are fine. `error`: nothing could be checked (an upstream failure, a refused quota); it says
 * nothing about search quality.
 */
export type MonitorRunStatus = 'ok' | 'regressed' | 'partial' | 'error';

export interface MonitorInfo {
  readonly id: string;
  readonly name: string;
  readonly scope: string;
  readonly interval: MonitorInterval;
  readonly enabled: boolean;
  /** Our own reason code; set while the monitor is paused. */
  readonly pausedReason: string | null;
  readonly lastStatus: MonitorRunStatus | null;
  readonly lastRunAt: number | null;
  readonly nextRunAt: number | null;
  readonly queries: ReadonlyArray<{
    readonly phrase: string;
    readonly categoryPath?: string | undefined;
    readonly expectSkus: readonly string[];
    readonly maxRank?: number | undefined;
  }>;
  /** Runs in a row that could not check every query (a pause counts as one); 0: the last run checked all. */
  readonly missedRuns: number;
  /** Rules broken as of the last run that could check them. */
  readonly regressions: readonly MonitorFinding[];
}

export interface MonitorRunInfo {
  readonly at: number;
  readonly status: MonitorRunStatus;
  readonly errorCode: string | null;
  readonly requests: number;
  /** False: the run was made with other queries than the monitor holds now, so its query numbers name old queries. */
  readonly currentQueries: boolean;
  readonly queries: ReadonlyArray<{
    readonly query: number;
    readonly status: 'pass' | 'fail' | 'unknown';
    readonly total: number | null;
    /** Position of each expected SKU; null: not in the window read. */
    readonly ranks: ReadonlyArray<number | null>;
  }>;
  readonly transitions: readonly MonitorTransition[];
  /** Set on the run that reported the monitor as no longer checking everything, or as checking it again. */
  readonly coverage?: 'lost' | 'restored';
}

export interface MonitorHost {
  list(): Promise<readonly MonitorInfo[]>;
  /** Undefined when there is no such monitor the caller may see. Newest run first. */
  history(
    id: string,
    limit: number,
  ): Promise<{ readonly monitor: MonitorInfo; readonly runs: readonly MonitorRunInfo[] } | undefined>;
}
