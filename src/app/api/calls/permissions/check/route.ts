// v2.0-c "Check with WhatsApp". 404 while WHATSAPP_CALLING_OUTBOUND_ENABLED is off (before the session is read).
// POST /api/calls/permissions/check { conversation_id }  agent and up with calls.use: reads Meta's current permission
//      for the chat's customer once, records it and answers the ConversationCallState | 502 { code: 'check_failed' }.
import { z } from 'zod';

import { parseIceServers } from '@/lib/calls/ice';
import { CALL_PERMISSION_CHECK_LIMIT } from '@/lib/calls/limits';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';
import { callingOutboundEnabled } from '@/lib/whatsapp/calling/flag';
import { syncCallPermission } from '@/lib/whatsapp/calling/permissions';
import { callGuard, failure, json, memberOf, notFound } from '../../_lib/guard';

const bodySchema = z.object({ conversation_id: z.uuid() }).strict();

export async function POST(request: Request) {
  if (!callingOutboundEnabled()) return notFound();
  try {
    const ctx = await callGuard(request);
    if (ctx instanceof Response) return ctx;
    const limit = await checkRateLimit(`calls:permission-check:${ctx.userId}`, CALL_PERMISSION_CHECK_LIMIT);
    if (!limit.success) return rateLimitResponse(limit);
    const parsed = bodySchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return json({ error: 'invalid', code: 'invalid' }, 400);
    const state = await syncCallPermission(memberOf(ctx), parsed.data.conversation_id);
    return json({ ...state, ...(state.can_call ? { ice_servers: parseIceServers() } : {}) });
  } catch (error) {
    return failure(error);
  }
}
