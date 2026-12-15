// SPDX-License-Identifier: Apache-2.0
import { Secret } from '@livesearch-bridge/core';
import { describe, expect, it } from 'vitest';
import { parsePassThrough } from '../src/index.ts';
import { nodeTarget } from './harness.ts';
import { definePassthroughSuite, headers, KEY_A } from './passthrough-suite.ts';

// The cases that run against a host are in passthrough-suite.ts; the Worker runs them too (P4-06).
definePassthroughSuite(nodeTarget);

describe('parsePassThrough', () => {
  it('builds a core scope with the key in a Secret', async () => {
    const r = await parsePassThrough(new Headers(headers(KEY_A)));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.scope.apiKey).toBeInstanceOf(Secret);
    expect(String(r.scope.apiKey)).not.toContain(KEY_A);
    expect(JSON.stringify(r)).not.toContain(KEY_A);
    expect(r.scope.credentialId).toMatch(/^pass-through:[0-9a-f]{16}$/);
    expect(r.scope).toMatchObject({ environment: 'production', api: 'catalog-service', customerGroup: '0' });
  });
});
