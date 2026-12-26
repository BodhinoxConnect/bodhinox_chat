/**
 * The address of the request, told by src/proxy.ts to code that has no Request object (requireRole() in a route). Only a
 * member with a custom role needs it: session.ts reads the area from it. The proxy always replaces a value the caller sent,
 * and the value is signed, so a request that reached the app without the proxy cannot make one up. Server only.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

export const ROUTE_HEADER = 'x-bodhinox-route';

function signature(pathname: string): Buffer | null {
  const key = process.env.AUTH_JWT_PRIVATE_KEY;
  return key ? createHmac('sha256', key).update(`route-address\0${pathname}`).digest() : null;
}

/** Puts this address on the request, instead of whatever was there. Without the signing key: no header, so no access. */
export function setRouteHeader(headers: Headers, pathname: string): void {
  const signed = signature(pathname);
  if (signed) headers.set(ROUTE_HEADER, `${signed.toString('hex')}.${pathname}`);
  else headers.delete(ROUTE_HEADER);
}

/** The address the proxy put there, or null when there is none or it is not ours. */
export function readRouteHeader(headers: Pick<Headers, 'get'>): string | null {
  const [, given, pathname] = /^([0-9a-f]{64})\.(\/.*)$/.exec(headers.get(ROUTE_HEADER) ?? '') ?? [];
  if (!given) return null;
  const expected = signature(pathname);
  return expected && timingSafeEqual(expected, Buffer.from(given, 'hex')) ? pathname : null;
}
