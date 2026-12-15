/**
 * Shared plumbing for the website chat visitor API (/api/public/webchat/[key]/**, v1.2-w2).
 *
 * - Every route answers a plain 404 first thing while WEBCHAT_ENABLED is off.
 * - Anonymous by design: no JWT, membership or CSRF token. The credential is the bearer visitor token
 *   in a header (never sent automatically by a browser), and each POST checks its own Origin. The
 *   proxy lets these paths through only while the switch is on.
 * - Keys and tokens are format-checked before the database is touched. Unknown, disabled or deleted
 *   widgets, a plan without web_chat and a suspended workspace all get the same plain 404.
 * - Responses are code-only on error and never cached (config sets its own cache header); logs carry
 *   no key, token, IP or customer content.
 */
import { Prisma } from '@prisma/client';
import { NextResponse } from 'next/server';
import { ForbiddenError } from '@/lib/auth/errors';
import { PlanLimitError } from '@/lib/billing/entitlements';
import { dataError } from '@/lib/data/errors';
import type { RateLimitResult } from '@/lib/rate-limit';
import { webchatEnabled } from '@/lib/webchat/config';
import { WebchatPublicError, WebchatRateLimited } from '@/lib/webchat/ingest';
import { WebchatBusy } from '@/lib/webchat/write-gate';
import { limitBurst } from '@/lib/webchat/limits';
import { isWidgetKey, WEBCHAT_MAX_BODY } from '@/lib/webchat/public-config';

export const NO_STORE = { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } as const;

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): NextResponse {
  return NextResponse.json(body, { status, headers: { ...NO_STORE, ...headers } });
}

/** The one 404 for every "not here" case, so a probe learns nothing. */
export function notFound(): NextResponse {
  return json({ code: 'not_found' }, 404);
}

export function tooMany(result: RateLimitResult): NextResponse {
  const retryAfter = Math.max(1, Math.ceil((result.reset - Date.now()) / 1000));
  return json({ code: 'too_many' }, 429, { 'Retry-After': String(retryAfter) });
}

/** A small JSON object body: 'too_large' past 16 KB, null when missing or not an object. */
export async function readBody(request: Request): Promise<Record<string, unknown> | 'too_large' | null> {
  const length = Number(request.headers.get('content-length') ?? '0');
  if (length > WEBCHAT_MAX_BODY) return 'too_large';
  const text = await request.text().catch(() => '');
  if (text.length > WEBCHAT_MAX_BODY) return 'too_large';
  if (!text) return null;
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

const STATUS: Record<WebchatPublicError['code'], number> = { not_found: 404, unauthorized: 401, invalid: 400, domain_not_allowed: 403,
  uploads_off: 403, unsupported_type: 415, consent_required: 400, details_required: 403 };

/** Worth retrying. P2024: no pool connection in time; P2028: a transaction could not start in time. */
function isBusy(error: unknown): boolean {
  if (error instanceof WebchatBusy) return true;
  const code = error instanceof Prisma.PrismaClientKnownRequestError ? error.code : null;
  if (code === 'P2024' || code === 'P2028') return true;
  // v1.2-w5: two contacts given the same phone at the same moment; the retry sees the other one.
  return dataError(error).code === '23505';
}

/** Code-only error mapping. Plan and suspension refusals are the plain 404. */
export function publicError(error: unknown, scope: string): NextResponse {
  if (error instanceof WebchatPublicError) return json({ code: error.code }, STATUS[error.code]);
  if (error instanceof WebchatRateLimited) return tooMany(error.result);
  if (error instanceof ForbiddenError) return json({ code: 'forbidden' }, 403);
  if (error instanceof PlanLimitError) return notFound();
  // Too many writes at once (the per-process gate, or the worker pool could not start a transaction
  // in time): 503 with Retry-After, so the widget retries instead of seeing a hard failure.
  if (isBusy(error)) {
    console.warn(`[webchat] ${scope} busy`);
    return json({ code: 'busy' }, 503, { 'Retry-After': '2' });
  }
  // The error's name only: never the key, token or anything the visitor sent.
  console.error(`[webchat] ${scope} failed`, error instanceof Error ? error.name : 'unknown');
  return json({ code: 'error' }, 500);
}

/** Switch, key format and the per-IP burst, in that order; a response to return, or null to go on. */
export function guard(request: Request, key: string): NextResponse | null {
  if (!webchatEnabled()) return notFound();
  if (!isWidgetKey(key)) return notFound();
  const limited = limitBurst(request);
  return limited ? tooMany(limited) : null;
}
