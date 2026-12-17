import { BlockList, isIP } from 'node:net';
import { limitNetwork, normalizeIp } from './request-ip';

/** v1.4-s: address ranges of a workspace's allowed list. Pure. */

/** "address/prefix", or null when it is not one address or range, or is wider than an IPv4 /8 or IPv6 /32. */
export function parseRange(raw: string): string | null {
  const parts = raw.trim().split('/');
  if (parts.length > 2) return null;
  // isIP first: normalizeIp forgives a port and brackets, which make no sense in a list.
  const address = isIP(parts[0]) ? normalizeIp(parts[0]) : null;
  if (!address) return null;
  const v6 = isIP(address) === 6;
  const widest = v6 ? 32 : 8, single = v6 ? 128 : 32;
  if (parts.length === 1) return `${address}/${single}`;
  if (!/^\d{1,3}$/.test(parts[1])) return null;
  const prefix = Number(parts[1]);
  return prefix >= widest && prefix <= single ? `${address}/${prefix}` : null;
}

/** Whether an address is in one of the ranges. An unknown address and an unreadable range never match. */
export function rangeMatcher(ranges: readonly string[]): (ip: string | null) => boolean {
  // One list per family: a BlockList reads an IPv4 caller as ::ffff:a.b.c.d, so "::/32" would let in all of IPv4.
  const lists = { 4: new BlockList(), 6: new BlockList() };
  for (const range of ranges) {
    const parsed = typeof range === 'string' ? parseRange(range) : null;
    if (!parsed) continue;
    const [address, prefix] = parsed.split('/');
    if (isIP(address) === 6) lists[6].addSubnet(address, Number(prefix), 'ipv6');
    else lists[4].addSubnet(address, Number(prefix), 'ipv4');
  }
  return (ip) => {
    const address = normalizeIp(ip);
    if (!address) return false;
    return isIP(address) === 6 ? lists[6].check(address, 'ipv6') : lists[4].check(address, 'ipv4');
  };
}

/** What "Add my current address" adds: the address, or its /64 for IPv6, whose ending devices change. */
export const suggestedRange = (ip: string): string => (isIP(ip) === 6 ? limitNetwork(ip) : `${ip}/32`);
