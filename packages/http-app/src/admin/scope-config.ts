// SPDX-License-Identifier: Apache-2.0
// A scope configuration as the admin API checks and stores it, shared by the scope routes and the config import.
import { parseAdminUrl, parseStorefrontUrl, type RawScope, scopeProblems } from '@livesearch-bridge/core';
import { invalid } from './errors.ts';
import type * as S from './schemas.ts';

export function rawScope(name: string, config: S.ScopeConfig): RawScope {
  let c = config;
  if (c.storefront !== undefined) {
    const parsed = parseStorefrontUrl(c.storefront.url);
    if ('url' in parsed) c = { ...c, storefront: { ...c.storefront, url: parsed.url } };
  }
  if (c.api !== 'optimizer' && c.adminUrl !== undefined) {
    const parsed = parseAdminUrl(c.adminUrl);
    if ('url' in parsed) c = { ...c, adminUrl: parsed.url };
  }
  return { name, ...c } as unknown as RawScope;
}

export function checkedScope(name: string, config: S.ScopeConfig): RawScope {
  const raw = rawScope(name, config);
  const problems = scopeProblems(raw);
  if (problems.length > 0) throw invalid(`The scope configuration is not valid: ${problems.join('; ')}.`);
  return raw;
}

/** The stored form: everything but the name (and never a key). */
export const configJson = (raw: RawScope): string => {
  const { name: _n, ...rest } = raw as unknown as Record<string, unknown>;
  return JSON.stringify(rest);
};
