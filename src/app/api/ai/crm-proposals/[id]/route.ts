// POST /api/ai/crm-proposals/<id> (v3.4-e): agents and above who can see the chat; Origin and CSRF proof, rate limited.
//   { action: 'accept' } queues the write; { action: 'dismiss' } closes the proposal; { action: 'undo' } queues the old value of a written one.
//   200 { status: 'queued' | 'dismissed' }: accepted is not written yet, load the list again for the result.
//   409 decided (somebody was first), not_listed (an admin took the field off the list), reconnect_needed, not_undoable or open (another value
//   for this field is waiting or being written in this chat).
//   400 invalid_request; 401; 403; 404 not_found, also for a chat this member may not see and while AI_CRM_WRITE_ENABLED is off; 429.
import { NextResponse } from 'next/server';

import { NO_STORE, UUID } from '@/lib/ai/assist/http';
import { CRM_PROPOSAL_ACTIONS, decideCrmProposal } from '@/lib/ai/crm-proposal-decisions';
import { aiCrmWriteEnabled } from '@/lib/ai/crm-reply-flags';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { assertMutation, requireSession } from '@/lib/auth/session';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

const refuse = (code: string, status: number) => NextResponse.json({ error: code, code }, { status, headers: NO_STORE });

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!aiCrmWriteEnabled()) return refuse('not_found', 404);
  try {
    const ctx = await requireRole('agent');
    await assertMutation(request, await requireSession(request));
    const limit = await checkRateLimit(`aiCrmProposal:${ctx.userId}`, RATE_LIMITS.send);
    if (!limit.success) return rateLimitResponse(limit);
    const body = (await request.json().catch(() => null)) as { action?: unknown } | null;
    const action = CRM_PROPOSAL_ACTIONS.find((known) => known === body?.action);
    // Nothing but the action: the field, the value and the record are never the browser's.
    if (!action || Object.keys(body ?? {}).length !== 1) return refuse('invalid_request', 400);
    const { id } = await params;
    if (!UUID.test(id)) return refuse('not_found', 404);
    const result = await decideCrmProposal({ accountId: ctx.accountId, userId: ctx.userId, role: ctx.role }, id, action);
    if (result === 'ok') return NextResponse.json({ status: action === 'dismiss' ? 'dismissed' : 'queued' }, { headers: NO_STORE });
    return refuse(result, result === 'not_found' ? 404 : 409);
  } catch (error) {
    return toErrorResponse(error);
  }
}
