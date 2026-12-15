// SPDX-License-Identifier: Apache-2.0
// `SqlDriver` over a Cloudflare D1 binding (ADR-0016). Web runtime: no Node imports. The D1 types are declared here,
// structurally, so this package needs no ambient Workers types; a real `D1Database` satisfies them.
import type { RunResult, SqlDriver, SqlStatement, SqlValue } from '@livesearch-bridge/storage';

/** The part of a D1 result this driver reads. */
export interface D1ResultLike<T = unknown> {
  readonly results?: T[];
  readonly meta: { readonly changes?: number; readonly last_row_id?: number };
}

export interface D1PreparedStatementLike {
  bind(...values: unknown[]): D1PreparedStatementLike;
  run<T = Record<string, unknown>>(): Promise<D1ResultLike<T>>;
}

/** The part of `D1Database` this driver uses. */
export interface D1DatabaseLike {
  prepare(query: string): D1PreparedStatementLike;
  batch<T = unknown>(statements: D1PreparedStatementLike[]): Promise<D1ResultLike<T>[]>;
}

/** D1 binds ArrayBuffer for blobs; a view is copied so only its own bytes are sent. */
function bindable(value: SqlValue): string | number | null | ArrayBuffer {
  if (value instanceof Uint8Array) return value.slice().buffer as ArrayBuffer;
  return value;
}

function summarise(result: D1ResultLike): RunResult {
  return { changes: result.meta.changes ?? 0, lastRowId: result.meta.last_row_id ?? null };
}

/**
 * D1 limits that bear on this driver (checked December 2026): 100 bound parameters per query, 100 KB per statement,
 * and a `batch` counts as ONE query against the per-invocation limit (50 on Free), whatever its length.
 */
export const D1_MAX_BOUND_PARAMETERS = 100;

export function createD1Driver(db: D1DatabaseLike): SqlDriver {
  const prepare = (s: SqlStatement): D1PreparedStatementLike => {
    const params = s.params ?? [];
    if (params.length > D1_MAX_BOUND_PARAMETERS) {
      throw new RangeError(
        `A statement binds ${params.length} parameters; D1 allows ${D1_MAX_BOUND_PARAMETERS}.`,
      );
    }
    const stmt = db.prepare(s.sql);
    return params.length === 0 ? stmt : stmt.bind(...params.map(bindable));
  };
  return {
    async all<T>(s: SqlStatement): Promise<T[]> {
      const result = await prepare(s).run<T>();
      return result.results ?? [];
    },
    async run(s) {
      return summarise(await prepare(s).run());
    },
    async batch(statements) {
      if (statements.length === 0) return [];
      // One D1 batch is one transaction: all statements apply or none do.
      return (await db.batch(statements.map(prepare))).map(summarise);
    },
    async close() {
      // A binding has nothing to close.
    },
  };
}
