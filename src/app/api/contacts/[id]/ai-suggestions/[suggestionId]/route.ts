// POST /api/contacts/<id>/ai-suggestions/<suggestionId> (v3.4-b, agent or above, Origin and CSRF proof, rate limited)
//   { action: 'use', current } writes the heard value to the contact's field; `current` is the value the card showed, exactly as the list
//   gave it (string or null). { action: 'dismiss' } closes the suggestion. 200 { status: 'used' | 'dismissed' }.
//   409 decided (somebody was first; nothing written), changed (the field has another value than `current` by now; nothing written, load the list
//   again) or not_writable (the custom field no longer takes the value; it can still be dismissed).
//   400 invalid_request; 401; 403; 404 not_found, also for a call this member may not see and while AI_CONTACT_DETAILS_V2_ENABLED is off; 429.
import { NextResponse } from 'next/server';

import { aiContactDetailsEnabled } from '@/lib/ai/contact-details-flag';
import { tenantOf } from '@/lib/audience/http';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { areaRole } from '@/lib/auth/custom-roles';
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
    const body = (await request.json().catch(() => null)) as { action?: unknown; current?: unknown } | null;
    const action = body?.action;
    if (action !== 'use' && action !== 'dismiss') return refuse('invalid_request', 400);
    const current = action === 'use' ? body?.current : null;
    if (current !== null && typeof current !== 'string') return refuse('invalid_request', 400);
    const callRole = areaRole(ctx, 'calls');
    if (!callRole) return refuse('not_found', 404);
    const { id, suggestionId } = await params;
    const result = await decideAiSuggestion(ctx.db, { ...tenantOf(ctx), userId: ctx.userId, callRole }, id, suggestionId, action, current);
    if (result === 'ok') return NextResponse.json({ status: action === 'use' ? 'used' : 'dismissed' }, { headers });
    return refuse(result, result === 'not_found' ? 404 : 409);
  } catch (error) {
    return toErrorResponse(error);
  }
}
