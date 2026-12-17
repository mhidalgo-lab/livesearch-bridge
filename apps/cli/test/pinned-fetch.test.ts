// SPDX-License-Identifier: Apache-2.0
// The client metadata fetch of `serve` (ADR-0019 amendment, THREAT_MODEL T51): the socket's own lookup vets every
// address, so a name that resolves to a private address is never connected to. No network: the resolver is a fake.
import type { LookupAddress } from 'node:dns';
import { describe, expect, it } from 'vitest';
import { pinnedFetch, vettedLookup } from '../src/pinned-fetch.ts';

function look(addresses: readonly string[] | Error, all: boolean) {
  const lookup = vettedLookup(async () => {
    if (addresses instanceof Error) throw addresses;
    return addresses;
  });
  return new Promise<{ error: Error | null; address: string | LookupAddress[]; family?: number }>((done) =>
    lookup('client.example.com', { all }, (error, address, family) =>
      done({ error, address, ...(family === undefined ? {} : { family }) }),
    ),
  );
}

describe('the vetted lookup', () => {
  it('passes public addresses through, in both callback forms', async () => {
    expect(await look(['93.184.216.34'], false)).toEqual({
      error: null,
      address: '93.184.216.34',
      family: 4,
    });
    expect(await look(['2606:4700:4700::1111', '1.1.1.1'], true)).toEqual({
      error: null,
      address: [
        { address: '2606:4700:4700::1111', family: 6 },
        { address: '1.1.1.1', family: 4 },
      ],
    });
  });

  it('refuses a name when any address is private, and when there is none', async () => {
    for (const addresses of [
      ['10.0.0.1'],
      ['1.1.1.1', '169.254.169.254'],
      ['::1'],
      ['::ffff:127.0.0.1'],
      [],
    ]) {
      const r = await look(addresses, true);
      expect(r.error?.message, addresses.join(',')).toBe('client metadata address refused');
    }
    expect((await look(new Error('ENOTFOUND'), false)).error?.message).toBe('ENOTFOUND');
  });

  it('connects to nothing for a private name, and refuses plain http', async () => {
    let asked = 0;
    const fetch = pinnedFetch(async () => {
      asked++;
      return ['127.0.0.1'];
    });
    await expect(fetch('https://client.example.com/c.json', { method: 'GET' })).rejects.toThrow(
      'client metadata address refused',
    );
    expect(asked).toBe(1);
    await expect(fetch('http://client.example.com/c.json', { method: 'GET' })).rejects.toThrow('refused');
    expect(asked).toBe(1);
  });
});
