import { NextResponse } from 'next/server';

import { toErrorResponse } from '@/lib/auth/account';
import { assertMutation, requireSession } from '@/lib/auth/session';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { PhoneLimitError, phonePushEnabled, type PhoneMember } from './phone-devices';

const headers = { 'Cache-Control': 'private, no-store' };

export const phoneAnswer = (body: unknown, status = 200) => NextResponse.json(body, { status, headers });
export const phoneRefusal = (code: string, status: number) => phoneAnswer({ error: code, code }, status);

/** The checks every write of the phone routes shares: session, mutation origin or token, switch, 30 writes a minute. */
export async function phoneWrite(request: Request, write: (member: PhoneMember, body: unknown) => Promise<Response>): Promise<Response> {
  try {
    const session = await requireSession(request);
    await assertMutation(request, session);
    if (!phonePushEnabled()) return phoneRefusal('push_disabled', 404);
    const limit = await checkRateLimit(`push:phones:${session.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    return await write(session, await request.json().catch(() => null));
  } catch (error) {
    if (error instanceof PhoneLimitError) return phoneRefusal('device_limit', 409);
    return toErrorResponse(error);
  }
}
