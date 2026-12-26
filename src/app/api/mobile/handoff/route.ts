// POST /api/mobile/handoff { purpose, provider? } — the phone app only (an admin's access token, no cookies).
// 200 { url, expires_in }: a one-time address the app opens in the phone's browser (src/lib/mobile/handoff.ts).
// 404 handoff_disabled: the switch is off, or this server cannot do that purpose yet. 400, 401, 403, 429.

import { NextResponse } from 'next/server';
import { z } from 'zod';
import { ForbiddenError, toErrorResponse } from '@/lib/auth/account';
import { UnauthorizedError } from '@/lib/auth/errors';
import { hasMinRole } from '@/lib/auth/roles';
import { assertMutation, requireSession } from '@/lib/auth/session';
import { mobileHandoffEnabled } from '@/lib/mobile/config';
import { createHandoff, HANDOFF_PURPOSES, handoffLive, handoffRole } from '@/lib/mobile/handoff';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';

export const runtime = 'nodejs';
const MEMBER_LIMIT = { limit: 10, windowMs: 60 * 60_000 };
const HEADERS = { 'Cache-Control': 'private, no-store' };
const Body = z.object({ purpose: z.enum(HANDOFF_PURPOSES), provider: z.string().trim().min(1).max(60).optional() }).strict();

const disabled = () => NextResponse.json({ error: 'handoff_disabled', code: 'handoff_disabled' }, { status: 404, headers: HEADERS });

export async function POST(request: Request) {
  try {
    if (!mobileHandoffEnabled()) return disabled();
    // The website connects on its own pages: a browser sign-in never makes an address.
    if (!request.headers.get('authorization')?.startsWith('Bearer ')) throw new UnauthorizedError();
    const session = await requireSession(request);
    await assertMutation(request, session);
    const parsed = Body.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return NextResponse.json({ error: 'invalid_request' }, { status: 400, headers: HEADERS });
    const { purpose } = parsed.data;
    if (!handoffLive(purpose)) return disabled();
    const role = handoffRole(session, purpose);
    if (!role || !hasMinRole(role, 'admin')) throw new ForbiddenError();
    const limit = await checkRateLimit(`mobileHandoff:${session.userId}`, MEMBER_LIMIT);
    if (!limit.success) return rateLimitResponse(limit);
    return NextResponse.json(await createHandoff({ ...session, role }, purpose), { headers: HEADERS });
  } catch (error) {
    return toErrorResponse(error);
  }
}
