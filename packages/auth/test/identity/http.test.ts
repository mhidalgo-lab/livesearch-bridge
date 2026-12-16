// SPDX-License-Identifier: Apache-2.0
// What reaches an identity provider and what comes back (THREAT_MODEL T11): bounded in time and size, no
// redirects, JSON only, and an error never repeats the response body.
import type { FetchLike } from '@livesearch-bridge/core';
import { describe, expect, it } from 'vitest';
import { allowListedFetch, checkEndpoint, IDP_MAX_RESPONSE_BYTES, idpJson } from '../../src/identity/http.ts';
import { isIdentityError } from '../../src/index.ts';

const serve =
  (res: () => Response): FetchLike =>
  async () =>
    res();

async function reason(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return 'ok';
  } catch (error) {
    if (isIdentityError(error)) return `${error.code}: ${error.message}`;
    throw error;
  }
}

describe('idpJson', () => {
  it('parses JSON of any status and returns the status', async () => {
    const f = serve(() => new Response('{"a":1}', { status: 400 }));
    expect(await idpJson(f, 'https://idp.example.test/x')).toEqual({ status: 400, body: { a: 1 } });
  });

  it('refuses redirects (never followed, never trusted)', async () => {
    let init: RequestInit | undefined;
    const f: FetchLike = async (_url, request) => {
      init = request.redirect === undefined ? {} : { redirect: request.redirect };
      return new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/latest' } });
    };
    expect(await reason(idpJson(f, 'https://idp.example.test/x'))).toMatch(/^idp_unavailable: .*redirect/);
    expect(init?.redirect).toBe('manual');
  });

  it('refuses a body above the cap, declared or streamed, without reading it all', async () => {
    const declared = serve(
      () => new Response('{}', { headers: { 'content-length': String(IDP_MAX_RESPONSE_BYTES + 1) } }),
    );
    expect(await reason(idpJson(declared, 'https://idp.example.test/x'))).toMatch(/too large/);
    let pulled = 0;
    const streamed = serve(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              pulled += 64 * 1024;
              controller.enqueue(new Uint8Array(64 * 1024).fill(0x20));
            },
          }),
        ),
    );
    expect(await reason(idpJson(streamed, 'https://idp.example.test/x'))).toMatch(/too large/);
    expect(pulled).toBeLessThan(IDP_MAX_RESPONSE_BYTES + 3 * 64 * 1024);
  });

  it('answers non-JSON and network failures as unavailable, without the body', async () => {
    const secret = `leak-${crypto.randomUUID()}`;
    const html = await reason(
      idpJson(
        serve(() => new Response(`<html>${secret}</html>`)),
        'https://idp.example.test/x',
      ),
    );
    expect(html).toMatch(/^idp_unavailable/);
    expect(html).not.toContain(secret);
    const down = await reason(
      idpJson(async () => {
        throw new TypeError(`connect failed ${secret}`);
      }, 'https://idp.example.test/x'),
    );
    expect(down).toMatch(/^idp_unavailable/);
    expect(down).not.toContain(secret);
  });

  it('gives up after the timeout', async () => {
    const hang: FetchLike = (_url, request) =>
      new Promise<Response>((_resolve, reject) => {
        request.signal?.addEventListener('abort', () =>
          reject(new DOMException('timed out', 'TimeoutError')),
        );
      });
    const outcome = await reason(idpJson(hang, 'https://idp.example.test/x', {}, 'discovery', 30));
    expect(outcome).toMatch(/^idp_unavailable: discovery is unreachable/);
  });
});

describe('checkEndpoint', () => {
  it('accepts https URLs, and http only for loopback when allowed', () => {
    expect(checkEndpoint('https://idp.example.test/token', false)?.href).toBe(
      'https://idp.example.test/token',
    );
    expect(checkEndpoint('http://idp.example.test/token', false)).toBeNull();
    expect(checkEndpoint('http://127.0.0.1:9000/token', false)).toBeNull();
    expect(checkEndpoint('http://127.0.0.1:9000/token', true)?.hostname).toBe('127.0.0.1');
    expect(checkEndpoint('http://idp.example.test/token', true)).toBeNull();
  });

  it('refuses credentials, fragments, other schemes and oversized values', () => {
    for (const bad of [
      'https://user:pw@idp.example.test/x',
      'https://idp.example.test/x#frag',
      'ftp://idp.example.test/x',
      'javascript:alert(1)',
      'not a url',
      `https://idp.example.test/${'a'.repeat(2100)}`,
      42,
      undefined,
    ]) {
      expect(checkEndpoint(bad, true), String(bad).slice(0, 40)).toBeNull();
    }
  });
});

describe('allowListedFetch', () => {
  const ok: FetchLike = async () => new Response('{}');
  const call = async (f: FetchLike, url: string) => reason(f(url, {}));
  it('lets an https request to a listed host through, redirects never followed', async () => {
    let seen: RequestInit | undefined;
    const f = allowListedFetch(
      async (_u, init) => {
        seen = init;
        return new Response('{}');
      },
      ['idp.example.test'],
    );
    expect(await call(f, 'https://idp.example.test/x')).toBe('ok');
    expect(seen?.redirect).toBe('manual');
  });

  it('refuses any other host, plain http, credentials in the URL and non-URLs, before a request is made', async () => {
    let calls = 0;
    const f = allowListedFetch(async () => {
      calls++;
      return new Response('{}');
    }, ['idp.example.test']);
    for (const url of [
      'https://evil.example.test/x',
      'https://idp.example.test.evil.test/x',
      'http://idp.example.test/x',
      'https://user:pw@idp.example.test/x',
      'https://idp.example.test:8443/x',
      'http://127.0.0.1:9/x',
      'not a url',
    ]) {
      expect(await call(f, url), url).toMatch(/^idp_unavailable: identity request refused/);
    }
    expect(calls).toBe(0);
  });

  it('accepts a loopback http host only when the test switch is on and the host is listed', async () => {
    expect(await call(allowListedFetch(ok, ['127.0.0.1:9000']), 'http://127.0.0.1:9000/x')).toMatch(
      /refused/,
    );
    const f = allowListedFetch(ok, ['127.0.0.1:9000'], { allowLoopback: true });
    expect(await call(f, 'http://127.0.0.1:9000/x')).toBe('ok');
    expect(await call(f, 'http://127.0.0.1:9001/x')).toMatch(/refused/);
    expect(await call(f, 'http://169.254.169.254/x')).toMatch(/refused/);
  });
});
