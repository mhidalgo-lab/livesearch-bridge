// SPDX-License-Identifier: Apache-2.0
// What a search answer proves. GraphQL can answer with data and field errors together: a null result, a null item, a
// zero beside an error. A SKU that was read is there; a SKU that was not read is missing only when nothing else is.

interface SearchResultLike<TItem> {
  readonly total_count?: number | null;
  readonly items?: ReadonlyArray<TItem | null> | null;
}

export interface SearchRead {
  /** Undefined when it was not reported, or when it is a zero that the rest of the answer does not support. */
  readonly total: number | undefined;
  /** By position; `undefined` where an item came back without a SKU, so that later ones keep their rank. */
  readonly skus: ReadonlyArray<string | undefined>;
  /** Every position of the window was read: a SKU that is not in `skus` is not in the window. */
  readonly complete: boolean;
}

export function readSearch<TItem>(
  result: SearchResultLike<TItem> | null | undefined,
  warnings: readonly unknown[],
  pageSize: number,
  skuOf: (item: TItem) => string | null | undefined,
): SearchRead {
  const items = result?.items ?? [];
  const skus = items.map((item) => (item == null ? undefined : skuOf(item)) ?? undefined);
  const reported = typeof result?.total_count === 'number' ? result.total_count : undefined;
  const total = reported === 0 && (warnings.length > 0 || items.length > 0) ? undefined : reported;
  const short =
    total !== undefined &&
    ((total > 0 && items.length === 0) || (warnings.length > 0 && items.length < Math.min(total, pageSize)));
  return { total, skus, complete: total !== undefined && !short && !skus.includes(undefined) };
}

/** Whether the search matched anything; `undefined` when the answer does not say. */
export function matched(read: SearchRead): boolean | undefined {
  if ((read.total ?? 0) > 0 || read.skus.some((s) => s !== undefined)) return true;
  return read.total === 0 ? false : undefined;
}

/** The position of a SKU, from 1; `null`: not in the window; `undefined`: the answer does not say. */
export function rankIn(read: SearchRead, sku: string): number | null | undefined {
  const at = read.skus.indexOf(sku);
  if (at >= 0) return at + 1;
  return read.complete ? null : undefined;
}

/** In a check's detail, where an error code would stand. */
export const INCOMPLETE_ANSWER = 'the answer was incomplete';
