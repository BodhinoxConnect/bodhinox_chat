// GET /api/ai/crm-proposals?conversation=<id> (v3.4-e): agents and above who can see the chat; read-only, calls no CRM and no AI.
//   200 { proposals: CrmProposalDto[] } (src/lib/ai/crm-proposal-decisions.ts): open ones first, then what was written or refused in 30 days, at
//   most 30. Dismissed, replaced and expired ones are left out. Phone numbers are masked for a member who sees masked numbers.
//   400 invalid_request for an id that is not a UUID; 403 for a viewer; 404 not_found for a chat that does not exist or is not theirs, and while
//   AI_CRM_WRITE_ENABLED is off.
import { NextResponse } from 'next/server';

import { NO_STORE, UUID } from '@/lib/ai/assist/http';
import { listCrmProposals } from '@/lib/ai/crm-proposal-decisions';
import { aiCrmWriteEnabled } from '@/lib/ai/crm-reply-flags';
import { requireRole, toErrorResponse } from '@/lib/auth/account';

const refuse = (code: string, status: number) => NextResponse.json({ error: code, code }, { status, headers: NO_STORE });

export async function GET(request: Request) {
  if (!aiCrmWriteEnabled()) return refuse('not_found', 404);
  try {
    const ctx = await requireRole('agent');
    const conversationId = new URL(request.url).searchParams.get('conversation') ?? '';
    if (!UUID.test(conversationId)) return refuse('invalid_request', 400);
    const proposals = await listCrmProposals({ accountId: ctx.accountId, userId: ctx.userId, role: ctx.role }, conversationId);
    return proposals ? NextResponse.json({ proposals }, { headers: NO_STORE }) : refuse('not_found', 404);
  } catch (error) {
    return toErrorResponse(error);
  }
}
