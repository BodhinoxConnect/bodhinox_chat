import { isIP } from 'node:net';
import type { Prisma } from '@prisma/client';

/**
 * The one place that decides a caller's IP address (v1.4-o): rate limits, audit rows and hashes.
 *
 * X-Real-IP is trusted first: Railway's edge overwrites it on every request with the address that
 * connected (docs/deployment/railway.md says how to confirm that after a deploy). Its
 * X-Forwarded-For reads "client, edge", so the rightmost hop there is a shared edge address; that hop
 * is only the fallback for hosts without X-Real-IP (local, tests). Hops to its left are never used:
 * a client can send any. This is safe only while the web service is reachable through the edge alone.
 * Addresses are never logged here.
 */
export const IP_TEXT_MAX = 45;

/** A canonical-enough address (no port, brackets or IPv4-mapped prefix), or null when it is not one. */
export function normalizeIp(raw: string | null | undefined): string | null {
  let value = raw?.trim().toLowerCase() ?? '';
  if (!value || value.length > IP_TEXT_MAX + 8) return null;
  value = value.replace(/^\[([^\]]*)\](:\d{1,5})?$/, '$1').replace(/^(\d{1,3}(?:\.\d{1,3}){3}):\d{1,5}$/, '$1');
  const mapped = value.replace(/^::ffff:(?=\d{1,3}\.)/, '');
  if (isIP(mapped) === 4) value = mapped;
  // isIP accepts a zone ("fe80::1%eth0"); PostgreSQL's inet does not.
  return value.length <= IP_TEXT_MAX && !value.includes('%') && isIP(value) ? value : null;
}

const lastHop = (value: string | null): string | undefined =>
  value?.split(',').map((hop) => hop.trim()).filter(Boolean).at(-1);

/** The caller's address, or null when no trusted header holds a valid one. */
export function requestIp(source: Request | Headers): string | null {
  const headers = source instanceof Headers ? source : source.headers;
  return normalizeIp(lastHop(headers.get('x-real-ip')) ?? lastHop(headers.get('x-forwarded-for')));
}

/** The caller's address for a rate-limit key; callers without one share the 'unknown' budget. */
export const requestIpKey = (source: Request | Headers): string => requestIp(source) ?? 'unknown';

/** A member's session cookie or access token (a JWT); an API key or a customer's request has neither. */
const fromMember = (headers: Headers): boolean =>
  /bnx_(access|refresh)=/.test(headers.get('cookie') ?? '') ||
  /^Bearer [\w-]+\.[\w-]+\.[\w-]+$/.test(headers.get('authorization')?.trim() ?? '');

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
