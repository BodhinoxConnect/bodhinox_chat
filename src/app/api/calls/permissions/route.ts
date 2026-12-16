// v2.0-c permission to call customers. 404 while WHATSAPP_CALLING_OUTBOUND_ENABLED is off (before the session is read).
// Agent and up with calls.use.
// GET  /api/calls/permissions?conversation_id=  one chat: ConversationCallState, plus ice_servers when it can be called now.
// GET  /api/calls/permissions?status&number_id&limit&cursor  { permissions, next_cursor }, newest change first; phone
//      numbers are masked for members who see masked numbers.
// POST /api/calls/permissions { conversation_id, body? }  ask once: 201 { message_id, via } | 202 { code: 'uncertain' }
//      (may have been sent; never sent again) | a refusal { code } | 429.
import { z } from 'zod';

import { requireRole } from '@/lib/auth/account';
import { requirePermission } from '@/lib/auth/permissions';
import { tenantOf } from '@/lib/audience/http';
import { parseIceServers } from '@/lib/calls/ice';
import { CALL_PERMISSION_READ_LIMIT, CALL_PERMISSION_REQUEST_LIMIT } from '@/lib/calls/limits';
import { UncertainDispatchError } from '@/lib/jobs/dispatch';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';
import { callingOutboundEnabled } from '@/lib/whatsapp/calling/flag';
import { getConversationCallState, listCallPermissions, parsePermissionFilter, requestCallPermission } from '@/lib/whatsapp/calling/permissions';
import { callGuard, failure, json, memberOf, notFound } from '../_lib/guard';

const uuid = z.uuid();
const bodySchema = z.object({ conversation_id: z.uuid(), body: z.string().max(4_000).optional() }).strict();

export async function GET(request: Request) {
  if (!callingOutboundEnabled()) return notFound();
  try {
    const ctx = await requireRole('agent');
    await requirePermission(tenantOf(ctx), 'calls.use');
    const limit = await checkRateLimit(`calls:permissions:${ctx.userId}`, CALL_PERMISSION_READ_LIMIT);
    if (!limit.success) return rateLimitResponse(limit);
    const params = new URL(request.url).searchParams;
    const conversationId = params.get('conversation_id');
    if (conversationId === null) return json(await listCallPermissions(memberOf(ctx), parsePermissionFilter(params)));
    if (!uuid.safeParse(conversationId).success) return notFound();
    const state = await getConversationCallState(memberOf(ctx), conversationId);
    return json({ ...state, ...(state.can_call ? { ice_servers: parseIceServers() } : {}) });
  } catch (error) {
    return failure(error);
  }
}

export async function POST(request: Request) {
  if (!callingOutboundEnabled()) return notFound();
  try {
    const ctx = await callGuard(request);
    if (ctx instanceof Response) return ctx;
    const limit = await checkRateLimit(`calls:permission-request:${ctx.userId}`, CALL_PERMISSION_REQUEST_LIMIT);
    if (!limit.success) return rateLimitResponse(limit);
    const parsed = bodySchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return json({ error: 'invalid', code: 'invalid' }, 400);
    const sent = await requestCallPermission({
      ...memberOf(ctx), conversationId: parsed.data.conversation_id, body: parsed.data.body, source: 'agent',
    });
    return json({ message_id: sent?.messageId ?? null, via: sent?.via ?? null }, 201);
  } catch (error) {
    if (error instanceof UncertainDispatchError) return json({ code: 'uncertain' }, 202);
    return failure(error);
  }
}
