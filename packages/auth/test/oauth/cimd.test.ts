// SPDX-License-Identifier: Apache-2.0
// Client ID metadata documents (ADR-0019, THREAT_MODEL): only listed hosts, no redirects, bounded in time and size,
// JSON only, the document must name itself, results cached and fetched once at a time.
import type { FetchLike } from '@livesearch-bridge/core';
import { describe, expect, it } from 'vitest';
import {
  checkClientIdUrl,
  createClientMetadataResolver,
  isPublicDnsHost,
  looksLikeCimdClientId,
  validateClientMetadataDocument,
} from '../../src/index.ts';

const ID = 'https://client.example.com/oauth/metadata.json';
const DOC = {
  client_id: ID,
  client_name: 'Example client',
  redirect_uris: ['https://client.example.com/cb', 'http://127.0.0.1/callback'],
  grant_types: ['authorization_code', 'refresh_token', 'urn:ietf:params:oauth:grant-type:device_code'],
  token_endpoint_auth_method: 'none',
};

const json = (body: unknown, init: ResponseInit = {}): Response =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
    ...init,
  });

function fakeClock(start = 1_800_000_000_000) {
  let now = start;
  return { now: () => now, advance: (ms: number) => (now += ms) };
}

function recordingFetch(answer: (url: string, init: RequestInit) => Promise<Response> | Response) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetch: FetchLike = async (url, init) => {
    calls.push({ url, init });
    return answer(url, init);
  };
  return { fetch, calls };
}

describe('client id URLs', () => {
  it('accepts a listed https host with a path', () => {
    expect(checkClientIdUrl(ID, ['client.example.com'])).toBeInstanceOf(URL);
    expect(checkClientIdUrl('https://client.example.com:8443/m', ['client.example.com:8443'])).toBeInstanceOf(
      URL,
    );
    expect(looksLikeCimdClientId(ID)).toBe(true);
    expect(looksLikeCimdClientId('lbc_abc')).toBe(false);
  });

  it('refuses unlisted hosts and bad URLs before any request', () => {
    const hosts = ['client.example.com'];
    expect(checkClientIdUrl('https://other.example.com/m', hosts)).toBe('host_not_allowed');
    expect(checkClientIdUrl('https://client.example.com:8443/m', hosts)).toBe('host_not_allowed');
    expect(checkClientIdUrl('https://sub.client.example.com/m', hosts)).toBe('host_not_allowed');
    expect(checkClientIdUrl(ID, [])).toBe('host_not_allowed');
    for (const bad of [
      'http://client.example.com/m',
      'https://client.example.com/',
      'https://client.example.com',
      'https://u:p@client.example.com/m',
      'https://client.example.com/m#x',
      'https://CLIENT.example.com/m',
      'https://client.example.com/a/../m',
      'https://client.example.com/m\u0000',
      `https://client.example.com/${'a'.repeat(600)}`,
      'not a url',
      42,
    ]) {
      expect(checkClientIdUrl(bad, hosts), String(bad)).toBe('client_id_invalid');
    }
  });

  it('with *, accepts public DNS names only', () => {
    expect(checkClientIdUrl(ID, 'any')).toBeInstanceOf(URL);
    for (const host of [
      '127.0.0.1',
      '10.0.0.1',
      '[::1]',
      '[fd00::1]',
      'localhost',
      'intranet',
      'db.internal',
      'printer.local',
      'x.localhost',
      '0x7f000001',
      '2130706433',
      'host.123',
    ]) {
      const r = checkClientIdUrl(`https://${host}/m`, 'any');
      expect(r === 'host_not_allowed' || r === 'client_id_invalid', host).toBe(true);
    }
    expect(isPublicDnsHost('client.example.com')).toBe(true);
    expect(isPublicDnsHost('169.254.169.254')).toBe(false);
  });

  it('accepts http loopback only in test mode', () => {
    const id = 'http://127.0.0.1:4000/m';
    expect(checkClientIdUrl(id, ['127.0.0.1:4000'])).toBe('client_id_invalid');
    expect(checkClientIdUrl(id, ['127.0.0.1:4000'], { allowLoopback: true })).toBeInstanceOf(URL);
  });
});

describe('metadata document validation', () => {
  it('normalises a valid document and drops grant types it does not support', () => {
    const r = validateClientMetadataDocument(ID, DOC);
    expect(r).toEqual({
      ok: true,
      client: {
        clientId: ID,
        kind: 'cimd',
        name: 'Example client',
        redirectUris: DOC.redirect_uris,
        authMethod: 'none',
        grantTypes: ['authorization_code', 'refresh_token'],
      },
    });
  });

  it('refuses a document that names another client, carries a secret or breaks a rule', () => {
    expect(validateClientMetadataDocument(ID, { ...DOC, client_id: 'https://evil.example/m' })).toEqual({
      ok: false,
      error: 'client_id_mismatch',
    });
    for (const bad of [
      null,
      [],
      'text',
      { ...DOC, client_secret: 'x' },
      { ...DOC, token_endpoint_auth_method: 'client_secret_basic' },
      { ...DOC, redirect_uris: [] },
      { ...DOC, redirect_uris: ['http://evil.example/cb'] },
      { ...DOC, client_name: 'x'.repeat(1001) },
      { ...DOC, grant_types: ['refresh_token'] },
      { ...DOC, response_types: ['token'] },
    ]) {
      expect(validateClientMetadataDocument(ID, bad), JSON.stringify(bad)).toMatchObject({ ok: false });
    }
  });

  it('cleans control and bidi characters out of the name', () => {
    const r = validateClientMetadataDocument(ID, { ...DOC, client_name: 'Good\u202e\u0007 name' });
    expect(r.ok && r.client.name).toBe('Good name');
  });
});

describe('the metadata resolver', () => {
  it('fetches once without following redirects, then serves the cache until it expires', async () => {
    const clock = fakeClock();
    const { fetch, calls } = recordingFetch(() => json(DOC));
    const resolver = createClientMetadataResolver({ fetch, hosts: ['client.example.com'], clock });
    expect((await resolver.resolve(ID)).ok).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.init.redirect).toBe('manual');
    expect(calls[0]?.init.method).toBe('GET');
    expect((await resolver.resolve(ID)).ok).toBe(true);
    expect(calls).toHaveLength(1);
    clock.advance(300_001);
    expect((await resolver.resolve(ID)).ok).toBe(true);
    expect(calls).toHaveLength(2);
  });

  it('never makes a request for a refused client id', async () => {
    const { fetch, calls } = recordingFetch(() => json(DOC));
    const resolver = createClientMetadataResolver({
      fetch,
      hosts: ['client.example.com'],
      clock: fakeClock(),
    });
    expect(await resolver.resolve('https://169.254.169.254/latest')).toEqual({
      ok: false,
      error: 'host_not_allowed',
    });
    expect(calls).toHaveLength(0);
  });

  it('single-flights concurrent resolutions of one URL', async () => {
    let release: (r: Response) => void = () => undefined;
    const { fetch, calls } = recordingFetch(
      () =>
        new Promise<Response>((resolve) => {
          release = resolve;
        }),
    );
    const resolver = createClientMetadataResolver({
      fetch,
      hosts: ['client.example.com'],
      clock: fakeClock(),
    });
    const all = Promise.all([resolver.resolve(ID), resolver.resolve(ID), resolver.resolve(ID)]);
    await Promise.resolve();
    release(json(DOC));
    const results = await all;
    expect(results.every((r) => r.ok)).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it('maps every failure to our own code, never the body', async () => {
    const cases: [() => Response | Promise<Response>, string][] = [
      [() => new Response(null, { status: 302, headers: { location: 'http://10.0.0.1/' } }), 'redirect'],
      [() => json({ error: 'secret text' }, { status: 404 }), 'status'],
      [
        () => new Response('<html>secret text</html>', { headers: { 'content-type': 'text/html' } }),
        'not_json',
      ],
      [() => new Response('{not json', { headers: { 'content-type': 'application/json' } }), 'not_json'],
      [() => json({ ...DOC, client_id: 'https://evil.example/m' }), 'client_id_mismatch'],
      [() => json({ ...DOC, redirect_uris: 'x' }), 'invalid_document'],
      [
        () =>
          new Response('x'.repeat(10), {
            headers: { 'content-type': 'application/json', 'content-length': String(1_000_000) },
          }),
        'too_large',
      ],
      [
        () =>
          new Response(JSON.stringify({ ...DOC, pad: 'x'.repeat(70_000) }), {
            headers: { 'content-type': 'application/json' },
          }),
        'too_large',
      ],
      [
        () => {
          throw new TypeError('connect ECONNREFUSED secret');
        },
        'unreachable',
      ],
    ];
    for (const [answer, error] of cases) {
      const { fetch } = recordingFetch(answer);
      const resolver = createClientMetadataResolver({
        fetch,
        hosts: ['client.example.com'],
        clock: fakeClock(),
      });
      const r = await resolver.resolve(ID);
      expect(r, error).toEqual({ ok: false, error });
      expect(JSON.stringify(r)).not.toContain('secret');
    }
  });

  it('accepts a +json content type', async () => {
    const { fetch } = recordingFetch(() =>
      json(DOC, { headers: { 'content-type': 'application/oauth-client+json; charset=utf-8' } }),
    );
    const resolver = createClientMetadataResolver({
      fetch,
      hosts: ['client.example.com'],
      clock: fakeClock(),
    });
    expect((await resolver.resolve(ID)).ok).toBe(true);
  });

  it('gives up on a slow server: no response, or a body that stops half way', async () => {
    const controller = new AbortController();
    const hang: FetchLike = (_url, init) =>
      new Promise<Response>((_, reject) => {
        init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      });
    const resolver = createClientMetadataResolver({
      fetch: hang,
      hosts: ['client.example.com'],
      clock: fakeClock(),
      timeoutSignal: () => controller.signal,
    });
    const pending = resolver.resolve(ID);
    controller.abort();
    expect(await pending).toEqual({ ok: false, error: 'timeout' });

    const slowBody = new AbortController();
    const trickle: FetchLike = async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(new TextEncoder().encode('{"client_id":'));
            // Never closes.
          },
        }),
        { headers: { 'content-type': 'application/json' } },
      );
    const r2 = createClientMetadataResolver({
      fetch: trickle,
      hosts: ['client.example.com'],
      clock: fakeClock(),
      timeoutSignal: () => slowBody.signal,
    });
    const p2 = r2.resolve(ID);
    await new Promise((r) => setTimeout(r, 5));
    slowBody.abort();
    expect(await p2).toEqual({ ok: false, error: 'timeout' });
  });

  it('remembers a failure briefly, then tries again', async () => {
    const clock = fakeClock();
    let fail = true;
    const { fetch, calls } = recordingFetch(() => (fail ? json({}, { status: 500 }) : json(DOC)));
    const resolver = createClientMetadataResolver({ fetch, hosts: ['client.example.com'], clock });
    expect((await resolver.resolve(ID)).ok).toBe(false);
    fail = false;
    expect((await resolver.resolve(ID)).ok).toBe(false);
    expect(calls).toHaveLength(1);
    clock.advance(30_001);
    expect((await resolver.resolve(ID)).ok).toBe(true);
    expect(calls).toHaveLength(2);
  });

  it('keeps at most maxEntries, least recently used first out', async () => {
    const ids = ['a', 'b', 'c'].map((n) => `https://client.example.com/${n}`);
    const { fetch, calls } = recordingFetch((url) => json({ ...DOC, client_id: url }));
    const resolver = createClientMetadataResolver({
      fetch,
      hosts: ['client.example.com'],
      clock: fakeClock(),
      maxEntries: 2,
    });
    await resolver.resolve(ids[0] as string);
    await resolver.resolve(ids[1] as string);
    await resolver.resolve(ids[0] as string); // a is now the most recent
    await resolver.resolve(ids[2] as string); // evicts b
    expect(resolver.size).toBe(2);
    expect(calls).toHaveLength(3);
    await resolver.resolve(ids[0] as string);
    expect(calls).toHaveLength(3);
    await resolver.resolve(ids[1] as string);
    expect(calls).toHaveLength(4);
  });
});
