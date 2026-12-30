// GET /api/contacts/<id>/ai-suggestions (v3.4-b, any member): 200 { suggestions: AiContactSuggestion[], can_decide }: what the AI heard in
// recorded calls that differs from what the contact has, newest first, at most 50. Only of calls this member may see (a custom role: by its
// level for calls, none without it); numbers inside values
// are masked for a member who sees masked numbers. Empty while AI_CONTACT_DETAILS_V2_ENABLED is off. 404 for an id that is not a UUID; 429.
import { NextResponse } from 'next/server';

import { tenantOf } from '@/lib/audience/http';
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account';
import { areaRole } from '@/lib/auth/custom-roles';
import { hasMinRole } from '@/lib/auth/roles';
import { listAiSuggestions } from '@/lib/contacts/ai-suggestions';
import { UUID_RE } from '@/lib/contacts/profile';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

const headers = { 'Cache-Control': 'private, no-store' };

export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const ctx = await getCurrentAccount();
    const limit = await checkRateLimit(`aiSuggestions:${ctx.userId}`, RATE_LIMITS.aiSuggestionsRead);
    if (!limit.success) return rateLimitResponse(limit);
    const { id } = await params;
    if (!UUID_RE.test(id)) return NextResponse.json({ error: 'not_found', code: 'not_found' }, { status: 404, headers });
    const role = areaRole(ctx, 'calls');
    return NextResponse.json({ suggestions: role ? await listAiSuggestions({ ...tenantOf(ctx), role }, id) : [], can_decide: hasMinRole(ctx.role, 'agent') }, { headers });
  } catch (error) {
    return toErrorResponse(error);
  }
}
