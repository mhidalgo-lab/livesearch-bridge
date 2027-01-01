// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { graphQLErrorToLbError, scopeHeaders } from '../src/graphql/client.ts';
import { createBudget, documents, ErrorCode, LbError, queryLiveSearch } from '../src/index.ts';
import { FakeLiveSearch, testContext, testScope } from './harness/index.ts';

const noSleep = { sleep: async () => undefined, jitter: () => 0 };
const vars = { phrase: 'tent', page_size: 5 };

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    return e instanceof LbError ? e.code : 'not-lb';
  }
  return 'no-error';
}

describe('queryLiveSearch', () => {
  it('returns data and turns valueCompletion into warnings', async () => {
    const fake = new FakeLiveSearch();
    const ctx = testContext({ fetch: fake.fetch });
    const r = await queryLiveSearch(
      ctx,
      testScope(),
      documents.PRODUCT_SEARCH_CATALOG,
      { phrase: 'mug' },
      noSleep,
    );
    expect(r.data.productSearch?.total_count).toBe(1);
    expect(r.warnings[0]?.message).toMatch(/non-nullable/);
    expect(fake.requests[0]?.headers['magento-customer-group']).toBe(
      'b6589fc6ab0dc82cf12099d1c2d40ab994e8410c',
    );
  });

  it('maps 401 and 403 to auth errors with a scope hint, without retrying', async () => {
    for (const [status, expected] of [
      [401, ErrorCode.UpstreamAuth],
      [403, ErrorCode.UpstreamForbidden],
    ] as const) {
      const fake = new FakeLiveSearch({ status });
      const ctx = testContext({ fetch: fake.fetch });
      expect(await code(queryLiveSearch(ctx, testScope(), documents.PRODUCT_PROBE, vars, noSleep))).toBe(
        expected,
      );
      expect(fake.requests).toHaveLength(1);
    }
  });

  it('retries 503 within budget and succeeds', async () => {
    const fake = new FakeLiveSearch({ failFirst: 2 });
    const ctx = testContext({ fetch: fake.fetch });
    const r = await queryLiveSearch(ctx, testScope(), documents.PRODUCT_PROBE, vars, noSleep);
    expect(r.attempts).toBe(3);
    expect(ctx.budget.used).toBe(3);
  });

  it('gives up when Retry-After asks for too long', async () => {
    const fake = new FakeLiveSearch({ failFirst: 5, retryAfter: '60' });
    const ctx = testContext({ fetch: fake.fetch });
    expect(await code(queryLiveSearch(ctx, testScope(), documents.PRODUCT_PROBE, vars, noSleep))).toBe(
      ErrorCode.UpstreamUnavailable,
    );
    expect(fake.requests).toHaveLength(1);
  });

  it('stops at the call budget', async () => {
    const fake = new FakeLiveSearch();
    const ctx = testContext({ fetch: fake.fetch, limits: { callBudget: 1 } });
    await queryLiveSearch(ctx, testScope(), documents.PRODUCT_PROBE, vars, noSleep);
    expect(await code(queryLiveSearch(ctx, testScope(), documents.PRODUCT_PROBE, vars, noSleep))).toBe(
      ErrorCode.BudgetExhausted,
    );
  });

  it('refuses responses over the byte cap before parsing', async () => {
    const big = async () => new Response(`{"data":{"x":"${'a'.repeat(200_000)}"}}`, { status: 200 });
    const ctx = testContext({ fetch: big, limits: { maxResponseBytes: 65_536 } });
    expect(await code(queryLiveSearch(ctx, testScope(), documents.PRODUCT_PROBE, vars, noSleep))).toBe(
      ErrorCode.LimitResponseTooLarge,
    );
  });

  it('never follows redirects', async () => {
    let mode: RequestRedirect | undefined;
    const redirecting = async (_u: string, init: RequestInit) => {
      mode = init.redirect;
      return new Response(null, { status: 302, headers: { location: 'https://elsewhere.example' } });
    };
    const ctx = testContext({ fetch: redirecting });
    expect(await code(queryLiveSearch(ctx, testScope(), documents.PRODUCT_PROBE, vars, noSleep))).toBe(
      ErrorCode.UpstreamError,
    );
    expect(mode).toBe('manual');
  });

  it('reports a rejected query with upstream text only in details', async () => {
    const fake = new FakeLiveSearch();
    const ctx = testContext({ fetch: fake.fetch });
    const err = await queryLiveSearch(
      ctx,
      testScope(),
      documents.PRODUCT_PROBE,
      { phrase: '', filter: [{ attribute: 'nope', eq: 'x' }] },
      noSleep,
    ).catch((e) => e);
    expect(err).toBeInstanceOf(LbError);
    expect((err as LbError).code).toBe(ErrorCode.UpstreamRejected);
    expect((err as LbError).message).not.toMatch(/nope/);
    expect((err as LbError).localDetails).toBe(false);
  });

  it('explains an unregistered environment id', () => {
    const e = graphQLErrorToLbError([
      { message: "Merchant Registry Message is not found - EnvironmentID: 'x'" },
    ]);
    expect(e.code).toBe('LB_UPSTREAM_REJECTED');
    expect(e.hint).toMatch(/LB_ENVIRONMENT/);
    expect(e.message).not.toMatch(/EnvironmentID/);
  });

  it('sends exactly one Content-Type header', async () => {
    const h = new Headers(await scopeHeaders(testScope(), 'r'));
    expect(h.get('content-type')).toBe('application/json');
  });
});

describe('cost and retries (ADR-0028)', () => {
  it('lets a tool retry beyond its declared cost, never beyond the call budget', async () => {
    const run = async (limit: number) => {
      const fake = new FakeLiveSearch({ failFirst: 2 });
      const ctx = testContext({ fetch: fake.fetch });
      const call = { ...ctx, budget: createBudget(limit) };
      const error = await queryLiveSearch(
        call,
        call.scopes.get(),
        documents.ATTRIBUTE_METADATA,
        {},
        noSleep,
      ).then(
        () => undefined,
        (e: unknown) => e,
      );
      return { requests: fake.requests.length, error };
    };
    expect(await run(20)).toEqual({ requests: 3, error: undefined });
    const capped = await run(2);
    expect(capped.requests).toBe(2);
    expect(capped.error).toMatchObject({ code: 'LB_UPSTREAM_UNAVAILABLE' });
  });
});
