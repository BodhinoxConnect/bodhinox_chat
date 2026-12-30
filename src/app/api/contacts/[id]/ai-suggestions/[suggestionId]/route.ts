// POST /api/contacts/<id>/ai-suggestions/<suggestionId> { action: 'use' | 'dismiss' } (v3.4-b, agent or above, Origin and CSRF proof, rate limited).
//   'use' writes the heard value to the contact's field, 'dismiss' closes the suggestion. 200 { status: 'used' | 'dismissed' }.
//   409 decided (somebody was first; nothing written) or not_writable (the custom field no longer takes the value; it can still be dismissed).
//   400 invalid_request; 401; 403; 404 not_found, also for a call this member may not see and while AI_CONTACT_DETAILS_V2_ENABLED is off; 429.
import { NextResponse } from 'next/server';

import { aiContactDetailsEnabled } from '@/lib/ai/contact-details-flag';
import { tenantOf } from '@/lib/audience/http';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { assertMutation, requireSession } from '@/lib/auth/session';
import { decideAiSuggestion } from '@/lib/contacts/ai-suggestions';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

const headers = { 'Cache-Control': 'private, no-store' };
const refuse = (code: string, status: number) => NextResponse.json({ error: code, code }, { status, headers });

export async function POST(request: Request, { params }: { params: Promise<{ id: string; suggestionId: string }> }) {
  if (!aiContactDetailsEnabled()) return refuse('not_found', 404);
  try {
    const ctx = await requireRole('agent');
    await assertMutation(request, await requireSession(request));
    const limit = await checkRateLimit(`aiSuggestionDecide:${ctx.userId}`, RATE_LIMITS.send);
    if (!limit.success) return rateLimitResponse(limit);
    const body = (await request.json().catch(() => null)) as { action?: unknown } | null;
    const action = body?.action;
    if (action !== 'use' && action !== 'dismiss') return refuse('invalid_request', 400);
    const { id, suggestionId } = await params;
    const result = await decideAiSuggestion(ctx.db, { ...tenantOf(ctx), userId: ctx.userId }, id, suggestionId, action);
    if (result === 'ok') return NextResponse.json({ status: action === 'use' ? 'used' : 'dismissed' }, { headers });
    return refuse(result, result === 'not_found' ? 404 : 409);
  } catch (error) {
    return toErrorResponse(error);
  }
}
