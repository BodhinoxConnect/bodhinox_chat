// v2.0-e2 the written text of one recorded call. 404 while WHATSAPP_CALL_RECORDING_ENABLED is off (before the session is read).
// GET  [?state=1]  agent and up with calls.use who can see the call: 200 { status: 'none' | 'pending' | 'ready' | 'empty' |
//      'failed', text, language, error, can_request } | 404 (also without a finished recording). With state=1 the text is left
//      out (the page waiting for it; its own rate limit). Serving the text is audited, once per member and call in 5 minutes.
// POST the same members with ai.assist, rate limited like the AI assistant: asks for it. The row and its job commit before this
//      answers: 202 { status: 'pending' } | 200 { status: 'exists' } (done, on its way, or cannot be written out) |
//      402 { code: 'member_limit' } over the member's own AI limit (nothing is queued) | 409 { code: 'limit' | 'not_available' }.
import { assistCaller } from '@/lib/ai/assist/http';
import { memberAiLimitsEnabled } from '@/lib/ai/member-limits';
import { requireRole } from '@/lib/auth/account';
import { requirePermission } from '@/lib/auth/permissions';
import { tenantOf } from '@/lib/audience/http';
import { callRecordingEnabled } from '@/lib/calls/recording-flag';
import { RECORDING_PLAY_LIMIT, TRANSCRIPT_STATE_LIMIT } from '@/lib/calls/recording-limits';
import { auditPlayback } from '@/lib/calls/recordings';
import { callTranscriptsConfigured } from '@/lib/calls/transcript-flag';
import { enqueueCallTranscript, readTranscript, requireCallTranscriptRoom } from '@/lib/calls/transcripts';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';
import { callGuard, callId, failure, json, notFound, type Params } from '../../_lib/guard';

export const runtime = 'nodejs';

export async function GET(request: Request, { params }: Params) {
  if (!callRecordingEnabled()) return notFound();
  try {
    const ctx = await requireRole('agent');
    const tenant = tenantOf(ctx);
    await requirePermission(tenant, 'calls.use');
    const stateOnly = new URL(request.url).searchParams.get('state') === '1';
    const limit = stateOnly ? await checkRateLimit(`calls:transcript-state:${ctx.userId}`, TRANSCRIPT_STATE_LIMIT)
      : await checkRateLimit(`calls:transcript:${ctx.userId}`, RECORDING_PLAY_LIMIT);
    if (!limit.success) return rateLimitResponse(limit);
    const id = await callId(params);
    if (!id) return notFound();
    const { status, error, can_request, language, text } = await readTranscript(tenant, id);
    const withText = text !== null && !stateOnly;
    // Before the text leaves: a reading that cannot be recorded is not served.
    if (withText) await auditPlayback({ ...tenant, userId: ctx.userId }, id, 'calls.transcript.viewed');
    return json({ status, text: withText ? text : null, language, error, can_request });
  } catch (error) {
    return failure(error);
  }
}

export async function POST(request: Request, { params }: Params) {
  if (!callRecordingEnabled()) return notFound();
  try {
    const ctx = await callGuard(request);
    if (ctx instanceof Response) return ctx;
    const caller = await assistCaller({ rateLimited: true });
    if ('response' in caller) return caller.response;
    const id = await callId(params);
    if (!id) return notFound();
    const { recording_id: recordingId, can_request: canRequest } = await readTranscript(tenantOf(ctx), id);
    if (canRequest && memberAiLimitsEnabled()) await requireCallTranscriptRoom(ctx.accountId, ctx.userId, recordingId);
    const result = callTranscriptsConfigured()
      ? await enqueueCallTranscript({ accountId: ctx.accountId, recordingId, requestedBy: ctx.userId }) : 'not_available';
    if (result === 'queued') return json({ status: 'pending' }, 202);
    return result === 'exists' ? json({ status: 'exists' }) : json({ error: result, code: result }, 409);
  } catch (error) {
    return failure(error);
  }
}
