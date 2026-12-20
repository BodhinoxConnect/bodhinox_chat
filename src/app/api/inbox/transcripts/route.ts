// GET /api/inbox/transcripts?conversation_id= (v1.5-a): every member, viewers included; 404 while VOICE_TRANSCRIPTS_ENABLED is off.
//   The written voice notes of a chat the caller can see (newest 500), and what they may do:
//   200 { transcripts: [{ message_id, status, text, language, error_code }], can_transcribe, can_translate, auto_transcribe }
//   (auto_transcribe, for every role: a new voice note is written out by itself, so its row is on its way).
//   A chat that does not exist or is not theirs gives an empty list. Read-only; no provider call.

import { NextResponse } from 'next/server';

import { isAiFeatureAvailable } from '@/lib/ai/settings';
import { voiceTranscriptsEnabled } from '@/lib/ai/transcribe/flag';
import { listConversationTranscripts, transcriptsAvailable } from '@/lib/ai/transcribe/repo';
import { tenantOf } from '@/lib/audience/http';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { can } from '@/lib/auth/permissions';
import { hasMinRole } from '@/lib/auth/roles';
import { withTenant } from '@/lib/db/tenant';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const NO_STORE = { 'Cache-Control': 'private, no-store' };

export async function GET(request: Request) {
  if (!voiceTranscriptsEnabled()) return NextResponse.json({ error: 'not_found' }, { status: 404, headers: NO_STORE });
  try {
    const ctx = await requireRole('viewer');
    const conversationId = new URL(request.url).searchParams.get('conversation_id') ?? '';
    if (!UUID.test(conversationId)) return NextResponse.json({ error: 'invalid_request' }, { status: 400, headers: NO_STORE });
    const member = tenantOf(ctx);
    const view = await withTenant(member, async (tx) => {
      const assist = hasMinRole(ctx.role, 'agent') && await can(tx, ctx, 'ai.assist');
      const available = await transcriptsAvailable(tx, ctx.accountId);
      return {
        transcripts: await listConversationTranscripts(tx, ctx.accountId, conversationId),
        can_transcribe: assist && available,
        auto_transcribe: available,
        can_translate: assist && (await isAiFeatureAvailable(tx, member, 'translate')).ok,
      };
    });
    return NextResponse.json(view, { headers: NO_STORE });
  } catch (error) {
    return toErrorResponse(error);
  }
}
