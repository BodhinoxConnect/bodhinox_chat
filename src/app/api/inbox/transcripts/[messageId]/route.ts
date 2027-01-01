// POST /api/inbox/transcripts/[messageId] (v1.5-a): agents and above with 'ai.assist', rate limited like the AI assistant;
//   404 while VOICE_TRANSCRIPTS_ENABLED is off. Queues one voice note to be written out (the row and its job commit before
//   this answers; no provider call here): 202 { status: 'pending' }; 200 { status: 'exists' } when it is done or on its way;
//   402 { code: 'member_limit' } over the member's own AI limit (nothing is queued); 404 unless the message is in a chat the
//   caller can see; 409 { reason: 'not_available' | 'limit' }; 422 not a voice note.
// Session and CSRF are enforced by the proxy.

import { NextResponse } from 'next/server';

import { assistCaller, NO_STORE, UUID } from '@/lib/ai/assist/http';
import { memberAiLimitsEnabled } from '@/lib/ai/member-limits';
import { enqueueTranscription, requireTranscriptionRoom } from '@/lib/ai/transcribe/enqueue';
import { voiceTranscriptsEnabled } from '@/lib/ai/transcribe/flag';
import { messageIsVisible, transcriptsAvailable } from '@/lib/ai/transcribe/repo';
import { tenantOf } from '@/lib/audience/http';
import { toErrorResponse } from '@/lib/auth/account';
import { withTenant } from '@/lib/db/tenant';

const answer = (status: number, body: Record<string, unknown>) => NextResponse.json(body, { status, headers: NO_STORE });

export async function POST(_request: Request, { params }: { params: Promise<{ messageId: string }> }) {
  if (!voiceTranscriptsEnabled()) return answer(404, { error: 'not_found' });
  try {
    const caller = await assistCaller({ rateLimited: true });
    if ('response' in caller) return caller.response;
    const { ctx } = caller;
    const { messageId } = await params;
    if (!UUID.test(messageId)) return answer(400, { error: 'invalid_request' });
    const { available, visible } = await withTenant(tenantOf(ctx), async (tx) => ({
      available: await transcriptsAvailable(tx, ctx.accountId),
      visible: await messageIsVisible(tx, ctx.accountId, messageId),
    }));
    if (!visible) return answer(404, { error: 'not_found' });
    if (!available) return answer(409, { reason: 'not_available' });
    if (memberAiLimitsEnabled()) await requireTranscriptionRoom(ctx.accountId, ctx.userId, messageId);
    const result = await enqueueTranscription({ accountId: ctx.accountId, messageId, requestedBy: ctx.userId });
    if (result === 'queued') return answer(202, { status: 'pending' });
    if (result === 'exists') return answer(200, { status: 'exists' });
    return result === 'limit' ? answer(409, { reason: 'limit' }) : answer(422, { reason: 'not_audio' });
  } catch (error) {
    return toErrorResponse(error);
  }
}
