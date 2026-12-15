// SPDX-License-Identifier: Apache-2.0
// Small IP address parser for the client address (web runtime: no `node:net`). It decides whether a forwarded hop is
// an address at all, and gives the key under which throttles and rate limits count a client: an IPv4 address as it
// is, an IPv6 address by its /64 (one subscriber usually holds a whole /64, so per-address keys would be free to mint).

const V4 = /^(?:0|[1-9][0-9]{0,2})(?:\.(?:0|[1-9][0-9]{0,2})){3}$/;

function parseV4(text: string): number[] | undefined {
  if (!V4.test(text)) return undefined;
  const parts = text.split('.').map(Number);
  return parts.every((n) => n <= 255) ? parts : undefined;
}

/** Eight 16-bit groups of an IPv6 address, or `undefined` when `text` is not one (zone ids and brackets are not). */
function parseV6(text: string): number[] | undefined {
  if (!/^[0-9a-fA-F:.]+$/.test(text) || !text.includes(':')) return undefined;
  const sides = text.split('::');
  if (sides.length > 2) return undefined;
  const groups = (part: string): number[] | undefined => {
    if (part === '') return [];
    const out: number[] = [];
    const items = part.split(':');
    for (const [i, item] of items.entries()) {
      if (item.includes('.')) {
        const v4 = parseV4(item);
        if (v4 === undefined || i !== items.length - 1) return undefined;
        out.push(((v4[0] as number) << 8) | (v4[1] as number), ((v4[2] as number) << 8) | (v4[3] as number));
      } else {
        if (!/^[0-9a-fA-F]{1,4}$/.test(item)) return undefined;
        out.push(Number.parseInt(item, 16));
      }
    }
    return out;
  };
  const head = groups(sides[0] as string);
  if (head === undefined) return undefined;
  if (sides.length === 1) return head.length === 8 ? head : undefined;
  const tail = groups(sides[1] as string);
  if (tail === undefined) return undefined;
  const missing = 8 - head.length - tail.length;
  // `::` stands for at least one group of zeros.
  if (missing < 1) return undefined;
  return [...head, ...Array<number>(missing).fill(0), ...tail];
}

/**
 * The throttling key of a client address: the IPv4 address (an IPv4-mapped IPv6 address counts as its IPv4 address),
 * or the /64 prefix of an IPv6 address written as `xxxx:xxxx:xxxx:xxxx::/64`. `undefined` when `text` is not an IP.
 */
export function clientKey(text: string): string | undefined {
  const v4 = parseV4(text);
  if (v4 !== undefined) return v4.join('.');
  const v6 = parseV6(text);
  if (v6 === undefined) return undefined;
  if (v6.slice(0, 5).every((g) => g === 0) && v6[5] === 0xffff) {
    return [
      (v6[6] as number) >> 8,
      (v6[6] as number) & 255,
      (v6[7] as number) >> 8,
      (v6[7] as number) & 255,
    ].join('.');
  }
  return `${v6
    .slice(0, 4)
    .map((g) => g.toString(16))
    .join(':')}::/64`;
}
