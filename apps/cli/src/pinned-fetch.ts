// SPDX-License-Identifier: Apache-2.0
// Client metadata documents on Node (ADR-0019 amendment, THREAT_MODEL T51). With `LB_OAUTH_CLIENT_METADATA_HOSTS=*`
// any public DNS name can be a client id, so a name that resolves to a private, loopback or link-local address must not
// make `serve` request its own network. The name is resolved here, every address is vetted, and the connection is
// made to a vetted address only: the lookup the TLS socket uses is this one, so there is no second resolution between
// the check and the connection (no DNS rebinding window). HTTPS only, no redirect followed, nothing else.
// The Worker needs none of this: its outbound requests leave from Cloudflare's network, never from the operator's.
import type { LookupAddress, LookupOptions } from 'node:dns';
import { lookup as dnsLookup } from 'node:dns/promises';
import type { IncomingMessage } from 'node:http';
import { request } from 'node:https';
import { Readable } from 'node:stream';
import { isPublicIpAddress, type ResolveHost } from '@livesearch-bridge/auth';
import type { FetchLike } from '@livesearch-bridge/core';

/** Every address of a name, as the operating system resolves it. */
export const systemResolveHost: ResolveHost = async (hostname) =>
  (await dnsLookup(hostname, { all: true, verbatim: true })).map((a) => a.address);

type LookupCallback = (
  error: NodeJS.ErrnoException | null,
  address: string | LookupAddress[],
  family?: number,
) => void;

/** The `lookup` a socket uses: resolves with `resolve`, refuses the name unless every address is public. */
export function vettedLookup(resolve: ResolveHost) {
  return (hostname: string, options: LookupOptions, callback: LookupCallback): void => {
    resolve(hostname).then(
      (addresses) => {
        if (addresses.length === 0 || !addresses.every(isPublicIpAddress)) {
          const error: NodeJS.ErrnoException = new Error('client metadata address refused');
          error.code = 'EADDRREFUSED';
          callback(error, '', 0);
          return;
        }
        const list = addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
        if (options.all === true) callback(null, list);
        else {
          const first = list[0] as LookupAddress;
          callback(null, first.address, first.family);
        }
      },
      (error: unknown) => callback(error instanceof Error ? error : new Error('lookup failed'), '', 0),
    );
  };
}

const NO_BODY = new Set([101, 204, 205, 304]);

/** A fetch for client metadata documents that connects only to vetted public addresses. */
export function pinnedFetch(resolve: ResolveHost = systemResolveHost): FetchLike {
  const lookup = vettedLookup(resolve);
  return (url, init) =>
    new Promise<Response>((done, fail) => {
      let target: URL;
      try {
        target = new URL(url);
      } catch {
        fail(new Error('client metadata URL refused'));
        return;
      }
      if (target.protocol !== 'https:') {
        fail(new Error('client metadata URL refused'));
        return;
      }
      const headers: Record<string, string> = {};
      new Headers(init.headers).forEach((value, key) => {
        headers[key] = value;
      });
      const req = request(
        target.href,
        {
          method: init.method ?? 'GET',
          headers,
          lookup: lookup as never,
          // A fresh connection every time: a pooled socket would skip the lookup above.
          agent: false,
          ...(init.signal ? { signal: init.signal } : {}),
        },
        (res: IncomingMessage) => {
          const out = new Headers();
          for (const [key, value] of Object.entries(res.headers)) {
            if (value === undefined) continue;
            for (const v of Array.isArray(value) ? value : [value]) out.append(key, v);
          }
          const status = res.statusCode ?? 502;
          const body = NO_BODY.has(status)
            ? null
            : (Readable.toWeb(res) as unknown as ReadableStream<Uint8Array>);
          if (body === null) res.resume();
          // `Response` refuses a status outside 200 to 599, and this callback runs outside the promise.
          try {
            done(new Response(body, { status, statusText: res.statusMessage ?? '', headers: out }));
          } catch {
            res.destroy();
            fail(new Error('response refused'));
          }
        },
      );
      req.on('error', fail);
      // Only text bodies are sent (a monitor webhook, ADR-0022).
      if (typeof init.body === 'string') req.end(init.body);
      else req.end();
    });
}
