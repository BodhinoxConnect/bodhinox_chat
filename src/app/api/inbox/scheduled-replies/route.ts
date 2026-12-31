// GET  /api/inbox/scheduled-replies?conversation_id= — the conversation's scheduled replies that still matter (any member).
//   200 { scheduled_replies: ScheduledReply[] }
// POST /api/inbox/scheduled-replies — { conversation_id, content, send_at, client_request_id? } (agent or above).
//   201 { scheduled_reply }, answered only after the row is stored.
//   400 empty | tooLong | tooLongInstagram | past | tooFarWhatsapp | tooFarInstagram | invalid_request;
//   With client_request_id (UUID), a repeat by the same member makes nothing: 200 { scheduled_reply: <the row as it is now>,
//   repeated: true }, also after its time; 409 request_id_reused for another body; 409 send_uncertain when the member can no
//   longer see the chat (the reply may still go out). A refusal uses up no id.
//   404 notFound; 409 windowClosed | humanAgentOff (Instagram) or an Instagram account refusal; 503 instagram_not_enabled.
// The channel comes from the conversation row, never from the client.
// A04, while INBOX_SCHEDULE_TOOLS_ENABLED is on (off: ignored and absent): POST also takes repeat: { rule: 'daily'|'weekdays'|'weekly',
//   until: 'YYYY-MM-DD' }, the last day in the workspace's time zone, at most 90 days ahead; send_at is the first message and gives the
//   time of day (and the weekday). 400 repeatEndTooEarly | repeatTooLong | repeatWeekday; 409 repeatExists (one live repeat for each
//   chat) | repeatNotPossible with `reason`. Every scheduled reply has `repeat` (null for a single one), and GET lists paused ones.

import { NextResponse } from 'next/server';

import { requireRole } from '@/lib/auth/account';
import { tenantOf } from '@/lib/audience/http';
import {
  assertNewScheduleRequest,
  createScheduledReply,
  listScheduledReplies,
  parseScheduleCreate,
  parseScheduleRequest,
  scheduledReplyErrorResponse,
  scheduledReplyHeaders,
  SCHEDULED_REPLY_WRITE_LIMIT,
} from '@/lib/inbox/scheduled-replies';
import { manualReplyBlock } from '@/lib/platform/lifecycle';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';

export async function GET(request: Request) {
  try {
    const ctx = await requireRole('viewer');
    const conversationId = new URL(request.url).searchParams.get('conversation_id') ?? '';
    const scheduled = await listScheduledReplies(tenantOf(ctx), conversationId);
    return NextResponse.json({ scheduled_replies: scheduled }, { headers: scheduledReplyHeaders });
  } catch (error) {
    return scheduledReplyErrorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    const ctx = await requireRole('agent');
    const body = await request.json().catch(() => null);
    const key = parseScheduleRequest(body);
    // Before the limit and the block, which would read as "not saved".
    if (key) await assertNewScheduleRequest(tenantOf(ctx), key);
    const limit = await checkRateLimit(`inbox:scheduled:${ctx.userId}`, SCHEDULED_REPLY_WRITE_LIMIT);
    if (!limit.success) return rateLimitResponse(limit);
    // A platform admin may block manual replies for a workspace (abuse); a scheduled one is a manual reply.
    // The demo workspace never sends, so nothing is scheduled there either.
    const block = await manualReplyBlock({ accountId: ctx.accountId, userId: ctx.userId, role: ctx.role });
    if (block) {
      const code = block === 'demo' ? 'demo_workspace' : 'workspace_manual_blocked';
      return NextResponse.json({ error: code, code }, { status: 403, headers: scheduledReplyHeaders });
    }
    const created = await createScheduledReply(tenantOf(ctx), { ...parseScheduleCreate(body), request: key });
    return NextResponse.json({ scheduled_reply: created }, { status: 201, headers: scheduledReplyHeaders });
  } catch (error) {
    return scheduledReplyErrorResponse(error);
  }
}
