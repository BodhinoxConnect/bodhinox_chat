/**
 * Plumbing for the anonymous web form APIs (/api/public/forms/**, v2.4-f; only while WEB_FORMS_ENABLED is on).
 *
 * - The proxy lets these paths through before any session handling (only while the switch is on); each POST
 *   checks its own Origin (assertOrigin).
 * - Keys are format-checked before the database is touched, then resolved through resolve_web_form with the
 *   worker client. All tenant work runs in withTenant(role 'owner') on the worker client (drafts.ts).
 * - Burst limits: per IP before anything is read, then per form once the key resolved (src/lib/web-forms/limits.ts).
 * - An unknown, draft or closed form and a suspended workspace all get the same plain 404.
 * - Responses are code-only and never cached; logs carry no key, token, ref or answer.
 */
import { NextResponse } from 'next/server';
import { AuthError } from '@/lib/auth/errors';
import { requestIpKey } from '@/lib/auth/request-ip';
import { PlanLimitError } from '@/lib/billing/entitlements';
import { checkRateLimit, type RateLimitOptions } from '@/lib/rate-limit';
import { MAX_STEP_BODY_BYTES } from '@/lib/web-forms/config';
import { PublicFormError } from '@/lib/web-forms/drafts';

export const NO_STORE = { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } as const;

export function json(body: unknown, status = 200): NextResponse {
  return NextResponse.json(body, { status, headers: NO_STORE });
}

/** The one 404 for every "not here" case, so a probe learns nothing. */
export const notFound = (): NextResponse => json({ code: 'not_found' }, 404);
export const tooMany = (): NextResponse => json({ code: 'too_many' }, 429);
export const tooLarge = (): NextResponse => json({ code: 'too_large' }, 413);

/** Client IP for the per-IP limits (src/lib/auth/request-ip.ts), or 'unknown'. */
export const clientIp = (request: Request): string => requestIpKey(request);

/** Shared burst limit (database count); true when allowed. */
export async function burstAllowed(scope: string, request: Request, options: RateLimitOptions): Promise<boolean> {
  return (await checkRateLimit(`webforms:${scope}:${clientIp(request)}`, options)).success;
}

/** A small JSON object body; 'too_large' over the cap, null when missing or not an object. */
export async function readBody(request: Request): Promise<Record<string, unknown> | 'too_large' | null> {
  const length = Number(request.headers.get('content-length') ?? '0');
  if (length > MAX_STEP_BODY_BYTES) return 'too_large';
  const text = await request.text().catch(() => '');
  if (Buffer.byteLength(text) > MAX_STEP_BODY_BYTES) return 'too_large';
  if (!text) return null;
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

/** A filled honeypot field: answer as if it worked and write nothing. */
export const isBot = (body: Record<string, unknown>) => typeof body.website === 'string' && body.website !== '';

/**
 * Code-only error mapping. Suspension (a plan error) is the plain 404; a durable-limit AuthError(429) is too_many;
 * a bad Origin is 403.
 */
export function publicError(error: unknown, scope: string): NextResponse {
  if (error instanceof PublicFormError) {
    return json(error.errors ? { code: error.code, errors: error.errors } : { code: error.code }, error.status);
  }
  if (error instanceof PlanLimitError) return notFound();
  if (error instanceof AuthError) {
    if (error.status === 429) return tooMany();
    if (error.status === 403) return json({ code: 'forbidden' }, 403);
  }
  // Names only: never the key, token, ref or any answer.
  console.error(`[web-forms] ${scope} failed`, error instanceof Error ? error.name : 'unknown');
  return json({ code: 'error' }, 500);
}
