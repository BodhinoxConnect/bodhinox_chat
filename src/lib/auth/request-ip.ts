import { isIP } from 'node:net';
import type { Prisma } from '@prisma/client';

/**
 * The one place that decides a caller's IP address (v1.4-o): rate limits, audit rows and hashes.
 *
 * Audit rows trust X-Real-IP first: Railway's docs name it as the client-address header, and the edge
 * should overwrite what a client sends. Its X-Forwarded-For reads "client, edge", so the rightmost hop
 * there is a shared edge address; that hop is only the fallback for hosts without X-Real-IP (local,
 * tests). Until the overwrite is confirmed (docs/deployment/railway.md), rate limits keep their
 * earlier rule: see requestIpKey. Both are safe only while the edge is the sole way in.
 * Addresses are never logged here.
 */
export const IP_TEXT_MAX = 45;

/** The URL parser gives the canonical form: lower case, no leading zeros, no dotted tail. */
const canonicalIpv6 = (ip: string): string => new URL(`http://[${ip}]`).hostname.slice(1, -1);

/** A canonical-enough address (no port, brackets or IPv4-mapped prefix), or null when it is not one. */
export function normalizeIp(raw: string | null | undefined): string | null {
  let value = raw?.trim().toLowerCase() ?? '';
  if (!value || value.length > IP_TEXT_MAX + 8) return null;
  value = value.replace(/^\[([^\]]*)\](:\d{1,5})?$/, '$1').replace(/^(\d{1,3}(?:\.\d{1,3}){3}):\d{1,5}$/, '$1');
  // isIP accepts a zone ("fe80::1%eth0"); PostgreSQL's inet does not.
  if (value.length > IP_TEXT_MAX || value.includes('%') || !isIP(value)) return null;
  // An IPv4-mapped address is that IPv4 caller, however it is written (::ffff:203.0.113.9, ::ffff:cb00:7109).
  const mapped = isIP(value) === 6 && canonicalIpv6(value).match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (!mapped) return value;
  return mapped.slice(1).flatMap((group) => [parseInt(group, 16) >> 8, parseInt(group, 16) & 255]).join('.');
}

const lastHop = (value: string | null): string | undefined =>
  value?.split(',').map((hop) => hop.trim()).filter(Boolean).at(-1);

/** The caller's address, or null when no trusted header holds a valid one. */
export function requestIp(source: Request | Headers): string | null {
  const headers = source instanceof Headers ? source : source.headers;
  return normalizeIp(lastHop(headers.get('x-real-ip')) ?? lastHop(headers.get('x-forwarded-for')));
}

/** An IPv6 subscriber holds a whole /64, so limits count that network as one caller. */
export function limitNetwork(ip: string): string {
  if (isIP(ip) !== 6) return ip;
  const [head, tail] = canonicalIpv6(ip).split('::');
  const left = head ? head.split(':') : [], right = tail ? tail.split(':') : [];
  const groups = tail === undefined ? left : [...left, ...Array(8 - left.length - right.length).fill('0'), ...right];
  return `${groups.slice(0, 4).join(':')}::/64`;
}

/**
 * The caller for a rate-limit key; callers without an address share the 'unknown' budget.
 *
 * RATE_LIMIT_REAL_IP_ENABLED=true (exactly): requestIp, with IPv6 counted per /64. Off, the rule from
 * before v1.4-o, unchanged: one X-Forwarded-For hop, else X-Real-IP, as sent. If the edge passed a
 * client's X-Real-IP through, trusting it here would give anyone an unlimited budget.
 * `legacyHop` is the hop the route used then: the rightmost, or the leftmost for invitations and /r/.
 */
export function requestIpKey(source: Request | Headers, legacyHop: 'last' | 'first' = 'last'): string {
  if (process.env.RATE_LIMIT_REAL_IP_ENABLED === 'true') {
    const ip = requestIp(source);
    return ip ? limitNetwork(ip) : 'unknown';
  }
  const headers = source instanceof Headers ? source : source.headers;
  const forwarded = headers.get('x-forwarded-for');
  const hop = legacyHop === 'first' ? forwarded?.split(',')[0].trim() : lastHop(forwarded);
  return (hop || headers.get('x-real-ip')?.trim() || 'unknown').slice(0, 64);
}

/** requestIpKey for a page, which has next/headers' read-only headers instead of a Request. */
export function pageIpKey(incoming: Pick<Headers, 'get'>): string {
  const address = new Headers();
  for (const name of ['x-real-ip', 'x-forwarded-for']) {
    const value = incoming.get(name);
    if (value) address.set(name, value);
  }
  return requestIpKey(address);
}

/**
 * A member's access token (a JWT) or session cookie; an API key or a customer's request has neither.
 * An Authorization header decides alone, so an API-key caller cannot add a cookie to look like a member.
 */
function fromMember(headers: Headers): boolean {
  const authorization = headers.get('authorization')?.trim();
  if (authorization) return /^Bearer [\w-]+\.[\w-]+\.[\w-]+$/.test(authorization);
  return /bnx_(access|refresh)=/.test(headers.get('cookie') ?? '');
}

/**
 * The address of the signed-in member whose request is being served. Null in the worker, scripts and
 * tests (no Next runtime), for API keys and anonymous requests, and whenever headers are unavailable.
 */
export async function currentRequestIp(): Promise<string | null> {
  if (!process.env.NEXT_RUNTIME) return null;
  try {
    const { headers } = await import('next/headers');
    const current = new Headers(await headers());
    return fromMember(current) ? requestIp(current) : null;
  } catch {
    return null;
  }
}

/**
 * For identity-role transactions, which do not use withTenant: the address that audit rows written
 * later in this transaction store (audit_logs.ip defaults to this transaction-local setting).
 */
export async function setAuditIp(tx: Pick<Prisma.TransactionClient, '$executeRaw'>, ip: string | null | undefined): Promise<void> {
  await tx.$executeRaw`SELECT set_config('app.client_ip', ${normalizeIp(ip) ?? ''}, true)`;
}
