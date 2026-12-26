// POST /api/mobile/handoff { purpose, provider? } — the phone app only (an admin's access token, no cookies).
// 200 { url, expires_in }: a one-time address the app opens in the phone's browser (src/lib/mobile/handoff.ts).
// `provider` is for purpose 'integration' only: 'shopify', 'google_sheets', 'zoom' or 'crm:<name>'.
// 404 handoff_disabled: the switch is off, or this server is not set up for that purpose; the app then hides Connect.
// 503 not_available: this server is not set up for that one provider; the others stay. 400, 401, 403, 429.

import { NextResponse } from 'next/server';
import { z } from 'zod';
import { ForbiddenError, toErrorResponse } from '@/lib/auth/account';
import { UnauthorizedError } from '@/lib/auth/errors';
import { hasMinRole } from '@/lib/auth/roles';
import { assertMutation, requireSession } from '@/lib/auth/session';
import { mobileHandoffEnabled } from '@/lib/mobile/config';
import { createHandoff, HANDOFF_PURPOSES, handoffLive, handoffRole } from '@/lib/mobile/handoff';
import { integrationConfigured, isIntegrationProvider, requireIntegrationRights } from '@/lib/mobile/handoff-integrations';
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
    const provider = purpose === 'integration' && isIntegrationProvider(parsed.data.provider) ? parsed.data.provider : null;
    if (purpose === 'integration' && !provider) return NextResponse.json({ error: 'invalid_request' }, { status: 400, headers: HEADERS });
    if (provider && !integrationConfigured(provider)) return NextResponse.json({ error: 'not_available', code: 'not_available' }, { status: 503, headers: HEADERS });
    if (!handoffLive(purpose, provider)) return disabled();
    const role = handoffRole(session, purpose, provider);
    if (!role || !hasMinRole(role, 'admin')) throw new ForbiddenError();
    if (provider) await requireIntegrationRights({ ...session, role }, provider);
    const limit = await checkRateLimit(`mobileHandoff:${session.userId}`, MEMBER_LIMIT);
    if (!limit.success) return rateLimitResponse(limit);
    return NextResponse.json(await createHandoff({ ...session, role }, purpose, provider), { headers: HEADERS });
  } catch (error) {
    return toErrorResponse(error);
  }
}
