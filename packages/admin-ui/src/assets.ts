// SPDX-License-Identifier: Apache-2.0
// Static assets of the panel: compiled into the bundle (`assets.generated.ts`) so `serve` and the Worker serve the
// same bytes without a file system or a static-assets binding.
import { GENERATED_ASSETS } from './assets.generated.ts';

export interface StaticAsset {
  /** Published file name, with a content hash (`admin.<hash>.css`). */
  readonly file: string;
  /** `Content-Type`. */
  readonly type: string;
  /** Subresource Integrity value for the tag (`sha384-...`). */
  readonly integrity: string;
  readonly body: string;
}

/** Where the assets are served. The host lets this path through without a session (sign-in pages use it too). */
export const ASSET_BASE: '/admin/assets' = '/admin/assets';
/** Hashed names never change content: cache for a year, never revalidate. */
export const ASSET_CACHE_CONTROL: 'public, max-age=31536000, immutable' =
  'public, max-age=31536000, immutable';

export const ASSETS: Readonly<Record<'css' | 'js', StaticAsset>> = GENERATED_ASSETS;

const BY_FILE: ReadonlyMap<string, StaticAsset> = new Map(Object.values(ASSETS).map((a) => [a.file, a]));

/** The asset published under `file`, if any (exact match: no paths, no other names). */
export function findAsset(file: string): StaticAsset | undefined {
  return BY_FILE.get(file);
}

export const assetHref = (asset: StaticAsset): string => `${ASSET_BASE}/${asset.file}`;

/** The response for `/admin/assets/<file>`, or a plain 404. */
export function assetResponse(file: string): Response {
  const asset = findAsset(file);
  if (asset === undefined) {
    return new Response('Not found', {
      status: 404,
      headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
    });
  }
  return new Response(asset.body, {
    headers: {
      'Content-Type': asset.type,
      'Cache-Control': ASSET_CACHE_CONTROL,
      'X-Content-Type-Options': 'nosniff',
      'Cross-Origin-Resource-Policy': 'same-origin',
    },
  });
}
