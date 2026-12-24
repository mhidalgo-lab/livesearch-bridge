// SPDX-License-Identifier: Apache-2.0
// Boot, single flight and backoff, run in Node over a real D1 database from Miniflare.
import { KeyRing, seal } from '@livesearch-bridge/auth';
import { silentLogger } from '@livesearch-bridge/core';
import { createSqlStorage } from '@livesearch-bridge/storage';
import type { D1DatabaseLike } from '@livesearch-bridge/storage-d1';
import { createD1Driver } from '@livesearch-bridge/storage-d1';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { BACKOFF_MAX_MS, BACKOFF_START_MS, boot, createBooter } from '../src/boot.ts';
import { randomKey } from './keys.ts';

let mf: Miniflare;
let n = 0;
beforeAll(async () => {
  mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: 'export default { fetch() { return new Response("ok"); } }',
      compatibilityDate: '2026-12-01',
      d1Databases: Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`DB${i}`, `lb-boot-${i}`])),
    }),
  );
  await mf.ready;
}, 60_000);
afterAll(() => mf.dispose());

const freshDb = async (): Promise<D1DatabaseLike> =>
  (await mf.getD1Database(`DB${n++}`)) as unknown as D1DatabaseLike;
const silent = silentLogger;
/** Bindings that always allow; the limiters have their own tests. */
const allow = { limit: async () => ({ success: true }) };
const bindings = {
  RATE_LIMIT_TOKEN: allow,
  RATE_LIMIT_USER: allow,
  RATE_LIMIT_CREDENTIAL: allow,
  AUTH_FAILURES: allow,
};

describe('boot', () => {
  it('migrates an empty database and serves readyz', async () => {
    const DB = await freshDb();
    const { app } = await boot({ DB, ...bindings, LB_MASTER_KEY: randomKey() } as never);
    const res = await app.fetch(new Request('http://x.test/readyz'));
    expect(res.status).toBe(200);
  });

  it('refuses to serve when a stored secret names a key id no configured key has', async () => {
    const DB = await freshDb();
    const other = await KeyRing.fromKeys([crypto.getRandomValues(new Uint8Array(32))]);
    const storage = createSqlStorage(createD1Driver(DB));
    await storage.migrate();
    const now = Date.now();
    await storage.createCredential(
      {
        id: 'c1',
        name: 'c1',
        kind: 'storefront-key',
        sealed: await seal(other, 'storefront-key', 'c1', 'some-key-value'),
        hint: '…alue',
        status: 'unknown',
        statusCode: null,
        checkedAt: null,
        createdAt: now,
        updatedAt: now,
      },
      {
        audit: {
          at: now,
          requestId: 'r',
          userId: null,
          tokenId: null,
          workspaceId: null,
          scopes: [],
          action: 'admin',
          name: 'seed',
          target: null,
          argNames: [],
          upstreamRequests: 0,
          durationMs: 0,
          outcome: 'ok',
          keyFingerprint: null,
        },
      },
    );
    const key = randomKey();
    await expect(boot({ DB, ...bindings, LB_MASTER_KEY: key } as never)).rejects.toThrow(
      /none of the configured keys/,
    );
    await expect(boot({ DB, ...bindings, LB_MASTER_KEY: key } as never)).rejects.not.toThrow(key);
  });

  it('warns about a deprecated setting once per isolate, by name (ADR-0027)', async () => {
    const lines: string[] = [];
    const spy = vi.spyOn(console, 'error').mockImplementation((l: string) => void lines.push(l));
    try {
      const key = randomKey();
      const deprecated = [
        {
          kind: 'env',
          name: 'LB_MASTER_KEY',
          replacement: 'LB_NEW',
          deprecatedIn: '1.1.0',
          removedIn: '2.0.0',
          docs: 'docs/guide/upgrading.md',
        },
      ] as const;
      const get = createBooter({ DB: await freshDb(), ...bindings, LB_MASTER_KEY: key } as never, {
        deprecated,
      });
      expect((await Promise.all([get(), get()])).map((s) => s.kind)).toEqual(['ready', 'ready']);
      await get();
      expect(lines.filter((l) => l.includes('LB_MASTER_KEY is deprecated'))).toHaveLength(1);
      expect(lines.join()).not.toContain(key);
    } finally {
      spy.mockRestore();
    }
  });

  it('needs the D1 binding', async () => {
    await expect(boot({ LB_MASTER_KEY: randomKey() } as never)).rejects.toThrow(/binding DB/);
  });

  it('boots in durable-object mode with the namespace, and without the Rate Limiting bindings it needs only AUTH_FAILURES', async () => {
    const DB = await freshDb();
    const env = {
      DB,
      AUTH_FAILURES: allow,
      RATE_LIMITER: { getByName: () => ({ take: async () => ({ ok: true }) }) },
      LB_MASTER_KEY: randomKey(),
      LB_RATE_LIMITER: 'durable-object',
    };
    await expect(boot(env as never)).resolves.toBeDefined();
  });

  it('refuses to boot without the binding its limiter mode needs (never silently unlimited)', async () => {
    const DB = await freshDb();
    const key = randomKey();
    await expect(boot({ DB, AUTH_FAILURES: allow, LB_MASTER_KEY: key } as never)).rejects.toThrow(
      /RATE_LIMIT_TOKEN/,
    );
    await expect(
      boot({ DB, AUTH_FAILURES: allow, LB_MASTER_KEY: key, LB_RATE_LIMITER: 'durable-object' } as never),
    ).rejects.toThrow(/RATE_LIMITER/);
    const { AUTH_FAILURES: _omit, ...rest } = bindings;
    await expect(boot({ DB, ...rest, LB_MASTER_KEY: key } as never)).rejects.toThrow(/AUTH_FAILURES/);
  });

  it('needs the OAuth Rate Limiting bindings only while LB_OAUTH=on (ADR-0019)', async () => {
    const key = randomKey();
    const oauthEnv = {
      LB_PUBLIC_URL: 'https://bridge.example.test',
      LB_PANEL_TOKEN_SIGNIN: 'on',
      LB_OAUTH: 'on',
    };
    const withoutOAuth = bindings;
    await expect(
      boot({ DB: await freshDb(), ...withoutOAuth, LB_MASTER_KEY: key } as never),
    ).resolves.toBeDefined();
    await expect(
      boot({ DB: await freshDb(), ...withoutOAuth, ...oauthEnv, LB_MASTER_KEY: key } as never),
    ).rejects.toThrow(/RATE_LIMIT_OAUTH/);
    await expect(
      boot({
        DB: await freshDb(),
        ...withoutOAuth,
        RATE_LIMIT_OAUTH: allow,
        RATE_LIMIT_OAUTH_REGISTER: allow,
        ...oauthEnv,
        LB_MASTER_KEY: key,
      } as never),
    ).resolves.toBeDefined();
  });
});

describe('createBooter', () => {
  it('boots once for concurrent callers and then reuses the app', async () => {
    const DB = await freshDb();
    let prepares = 0;
    const counting: D1DatabaseLike = {
      prepare: (q) => {
        prepares++;
        return DB.prepare(q);
      },
      batch: (s) => DB.batch(s),
    };
    const get = createBooter({ DB: counting, ...bindings, LB_MASTER_KEY: randomKey() } as never, {
      log: silent,
    });
    const states = await Promise.all([get(), get(), get(), get()]);
    expect(new Set(states.map((s) => (s.kind === 'ready' ? s.booted : null))).size).toBe(1);
    const after = prepares;
    expect((await get()).kind).toBe('ready');
    expect(prepares).toBe(after);
  });

  it('backs off 1 s, doubling to 60 s, and retries only after the wait', async () => {
    let t = 1_000_000;
    let attempts = 0;
    const env = {
      get DB() {
        attempts++;
        return undefined;
      },
      LB_MASTER_KEY: randomKey(),
    };
    const get = createBooter(env as never, { now: () => t, log: silent });
    const waits: number[] = [];
    for (let i = 0; i < 9; i++) {
      const s = await get();
      expect(s.kind).toBe('unavailable');
      if (s.kind === 'unavailable') waits.push(s.retryAfterSeconds);
      // Inside the window: no new attempt.
      const before = attempts;
      await get();
      expect(attempts).toBe(before);
      t += (waits[waits.length - 1] as number) * 1000;
    }
    expect(waits).toEqual([1, 2, 4, 8, 16, 32, 60, 60, 60]);
    expect(BACKOFF_START_MS).toBe(1000);
    expect(BACKOFF_MAX_MS).toBe(60_000);
  });

  it('treats a boot that never finishes as a failure with backoff, and recovers on the retry', async () => {
    const DB = await freshDb();
    let hang = true;
    let batches = 0;
    const stuck: D1DatabaseLike = {
      prepare: (q) => DB.prepare(q),
      batch: (s) => {
        batches++;
        return hang ? new Promise(() => undefined) : DB.batch(s);
      },
    };
    const t = 1_000_000;
    const get = createBooter({ DB: stuck, ...bindings, LB_MASTER_KEY: randomKey() } as never, {
      now: () => t,
      log: silent,
      // Long enough for a real boot (every migration on Miniflare D1) on a busy machine.
      timeoutMs: 5_000,
    });
    const first = await get();
    expect(first).toEqual({ kind: 'unavailable', retryAfterSeconds: 1 });
    // Inside the backoff nobody starts another boot.
    const seen = batches;
    expect((await get()).kind).toBe('unavailable');
    expect(batches).toBe(seen);
    // `retry` skips the backoff (the scheduled jobs).
    hang = false;
    expect((await get({ retry: true })).kind).toBe('ready');
  });

  it('retry skips the backoff after a failure, once, and joins a boot already in flight', async () => {
    let attempts = 0;
    const env = {
      get DB() {
        attempts++;
        return undefined;
      },
      LB_MASTER_KEY: randomKey(),
    };
    const get = createBooter(env as never, { now: () => 1_000_000, log: silent });
    expect((await get()).kind).toBe('unavailable');
    const perBoot = attempts; // the environment is read a few times by one boot
    expect(perBoot).toBeGreaterThan(0);
    expect((await get()).kind).toBe('unavailable'); // backing off
    expect(attempts).toBe(perBoot);
    expect((await get({ retry: true })).kind).toBe('unavailable');
    expect(attempts).toBe(2 * perBoot);
  });
});
