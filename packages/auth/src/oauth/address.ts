// SPDX-License-Identifier: Apache-2.0
// Which IP addresses a client metadata fetch may reach (ADR-0019, T51). Only global unicast addresses: never loopback,
// private, link-local, carrier-grade NAT, unique-local, multicast, documentation, benchmarking or reserved ranges, and
// never an IPv6 address that embeds an IPv4 one (mapped, NAT64, 6to4, Teredo), whose real target is the embedded
// address. Web runtime: the host resolves names (Node, `node:dns`) and asks this module.

/** IPv4 ranges that are not globally reachable: [first octets as a 32-bit number, prefix length]. */
const V4_BLOCKED: ReadonlyArray<readonly [number, number]> = [
  [0x00000000, 8], // this network
  [0x0a000000, 8], // private
  [0x64400000, 10], // carrier-grade NAT
  [0x7f000000, 8], // loopback
  [0xa9fe0000, 16], // link-local (cloud metadata lives here)
  [0xac100000, 12], // private
  [0xc0000000, 24], // IETF protocol assignments
  [0xc0000200, 24], // documentation
  [0xc0586300, 24], // 6to4 relay anycast
  [0xc0a80000, 16], // private
  [0xc6120000, 15], // benchmarking
  [0xc6336400, 24], // documentation
  [0xcb007100, 24], // documentation
  [0xe0000000, 4], // multicast
  [0xf0000000, 4], // reserved and broadcast
];

function parseV4(text: string): number | undefined {
  const parts = text.split('.');
  if (parts.length !== 4) return undefined;
  let n = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return undefined;
    const v = Number(p);
    if (v > 255) return undefined;
    n = n * 256 + v;
  }
  return n;
}

const v4Public = (n: number): boolean =>
  !V4_BLOCKED.some(([base, bits]) => {
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    return (n & mask) >>> 0 === base;
  });

/** Eight 16-bit groups of an IPv6 address (with an optional embedded IPv4 tail), else undefined. */
function parseV6(text: string): number[] | undefined {
  let s = text;
  if (s.startsWith('[') && s.endsWith(']')) s = s.slice(1, -1);
  const zone = s.indexOf('%');
  if (zone >= 0) s = s.slice(0, zone);
  if (!/^[0-9a-fA-F:.]+$/.test(s)) return undefined;
  let tail: number[] = [];
  const lastColon = s.lastIndexOf(':');
  if (s.includes('.')) {
    const v4 = parseV4(s.slice(lastColon + 1));
    if (v4 === undefined) return undefined;
    tail = [v4 >>> 16, v4 & 0xffff];
    s = `${s.slice(0, lastColon + 1)}x`;
  }
  const halves = s.split('::');
  if (halves.length > 2) return undefined;
  const read = (part: string): number[] | undefined => {
    if (part === '') return [];
    const out: number[] = [];
    for (const g of part.split(':')) {
      if (g === 'x') {
        out.push(...tail);
        continue;
      }
      if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return undefined;
      out.push(Number.parseInt(g, 16));
    }
    return out;
  };
  const head = read(halves[0] as string);
  const rest = halves.length === 2 ? read(halves[1] as string) : [];
  if (head === undefined || rest === undefined) return undefined;
  if (halves.length === 1) return head.length === 8 ? head : undefined;
  const fill = 8 - head.length - rest.length;
  if (fill < 1) return undefined;
  return [...head, ...new Array<number>(fill).fill(0), ...rest];
}

function v6Public(g: readonly number[]): boolean {
  const [a = 0, b = 0] = g;
  // Only global unicast (2000::/3) is ever public.
  if ((a & 0xe000) !== 0x2000) return false;
  if (a === 0x2001 && b < 0x0200) return false; // IETF special purpose (Teredo, ORCHID, benchmarking...)
  if (a === 0x2001 && b === 0x0db8) return false; // documentation
  if (a === 0x2002) return false; // 6to4: the real target is an embedded IPv4 address
  if (a === 0x3fff && b < 0x1000) return false; // documentation (RFC 9637)
  return true;
}

/** True for an address a client metadata fetch may connect to: a global unicast IPv4 or IPv6 address. */
export function isPublicIpAddress(address: string): boolean {
  if (typeof address !== 'string' || address.length === 0 || address.length > 64) return false;
  const v4 = parseV4(address);
  if (v4 !== undefined) return v4Public(v4);
  const v6 = parseV6(address);
  // Mapped (::ffff:0:0/96), compatible (::/96) and NAT64 (64:ff9b::/96) forms are all outside 2000::/3: refused.
  return v6 !== undefined && v6Public(v6);
}

/** A host's resolver (Node: `node:dns` lookup with every address). Returns the addresses as text. */
export type ResolveHost = (hostname: string) => Promise<readonly string[]>;
