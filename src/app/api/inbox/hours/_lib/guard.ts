// Shared by the /api/inbox/hours routes (v3.0-c): the admin write check and the answers.
import { NextResponse } from 'next/server';
import type { z } from 'zod';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { assertMutation, requireSession } from '@/lib/auth/session';
import { tenantOf } from '@/lib/audience/http';
import type { TenantContext } from '@/lib/db/tenant';
import { getT } from '@/lib/i18n/translate';
import { workingHoursV2Enabled } from '@/lib/inbox/hours';
import { HoursError, type HoursErrorCode } from '@/lib/inbox/hours-settings';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

const t = getT('Validation.inboxHours');
const headers = { 'Cache-Control': 'private, no-store' };

export const json = (body: unknown, status = 200) => NextResponse.json(body, { status, headers });
export const notFound = () => json({ error: 'Not found' }, 404);

export function failure(error: unknown): Response {
  if (error instanceof HoursError) return json({ error: t(error.code), code: error.code }, error.status);
  return toErrorResponse(error);
}

/**
 * One admin write: 404 while WORKING_HOURS_V2_ENABLED is off (before the session is read), then role, session,
 * mutation origin and CSRF, the rate limit and the strict body, whose refusal answers `invalid`.
 */
export async function hoursWrite<T>(request: Request, schema: z.ZodType<T>, invalid: HoursErrorCode,
  work: (tenant: TenantContext, body: T) => Promise<Response>): Promise<Response> {
  if (!workingHoursV2Enabled()) return notFound();
  try {
    const ctx = await requireRole('admin');
    await assertMutation(request, await requireSession(request));
    const limit = await checkRateLimit(`inboxHours:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    const parsed = schema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) throw new HoursError(invalid);
    return await work(tenantOf(ctx), parsed.data);
  } catch (error) {
    return failure(error);
  }
}
