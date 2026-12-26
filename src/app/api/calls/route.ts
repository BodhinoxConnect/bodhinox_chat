// v2.0-d call history. 404 while WHATSAPP_CALLING_ENABLED is off (before the session is read), except as said below.
// GET /api/calls?tab=all|missed|incoming|outgoing&number_id&agent_id&contact_id&conversation_id&from&to&limit&cursor
//     any member: { calls: CallListItem[], next_cursor } newest first (Missed: unreturned calls first). A member sees
//     the calls of the conversations they see; phone numbers are masked for members who see masked numbers. Never
//     returns SDP or Meta's call id. No calls.use needed (that permission is for taking calls).
//     ca1-e: with &include=voice[&source=all|whatsapp|voice][&line_id] and VOICE_AGENT_ENABLED on, also AI calls
//     (VoiceCallListItem, kind 'voice') for members with voice.use, even while WhatsApp calling is off. Without include=voice
//     nothing changes: only the Calls page and the chat ask for it.
//     ca2-e: with &conversation_id too, the confirmed AI calls of that chat, or of its contact when a call has no chat of its own
//     (WhatsApp chats only), as far as the member may see them.
// POST /api/calls { call_id, conversation_id, sdp_offer } (v2.0-c; 404 while WHATSAPP_CALLING_OUTBOUND_ENABLED is off)
//     agent and up with calls.use: call the chat's customer. call_id is made by the browser. 201 { id, status: 'dialing' } |
//     202 { id, code: 'uncertain' } (never dialled again) | a refusal { code } | 429.
import { z } from 'zod';

import { getCurrentAccount } from '@/lib/auth/account';
import { tenantOf } from '@/lib/audience/http';
import { listCalls, parseCallFilter } from '@/lib/calls/call-list';
import { CALL_LIST_LIMIT, CALL_PLACE_LIMIT } from '@/lib/calls/limits';
import { placeCall } from '@/lib/calls/outbound';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';
import { listAllCalls } from '@/lib/voice/call-list';
import { voiceAgentEnabled } from '@/lib/voice/flag';
import { callingEnabled, callingOutboundEnabled } from '@/lib/whatsapp/calling/flag';
import { callGuard, failure, json, memberOf, notFound } from './_lib/guard';

const placeSchema = z.object({ call_id: z.uuid(), conversation_id: z.uuid(), sdp_offer: z.string() }).strict();

export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const whatsapp = callingEnabled();
  const voice = params.get('include') === 'voice' && voiceAgentEnabled();
  if (!whatsapp && !voice) return notFound();
  try {
    const ctx = await getCurrentAccount();
    const limit = await checkRateLimit(`calls:list:${ctx.userId}`, CALL_LIST_LIMIT);
    if (!limit.success) return rateLimitResponse(limit);
    const filter = parseCallFilter(params);
    return json(voice ? await listAllCalls(tenantOf(ctx), filter, { whatsapp }) : await listCalls(tenantOf(ctx), filter));
  } catch (error) {
    return failure(error);
  }
}

export async function POST(request: Request) {
  if (!callingOutboundEnabled()) return notFound();
  try {
    const ctx = await callGuard(request);
    if (ctx instanceof Response) return ctx;
    const limit = await checkRateLimit(`calls:place:${ctx.userId}`, CALL_PLACE_LIMIT);
    if (!limit.success) return rateLimitResponse(limit);
    const body = placeSchema.safeParse(await request.json().catch(() => null));
    if (!body.success) return json({ error: 'invalid', code: 'invalid' }, 400);
    const placed = await placeCall(memberOf(ctx), {
      callId: body.data.call_id.toLowerCase(), conversationId: body.data.conversation_id, sdpOffer: body.data.sdp_offer,
    });
    return placed.status === 'dialing' ? json(placed, 201) : json({ id: placed.id, code: 'uncertain' }, 202);
  } catch (error) {
    return failure(error);
  }
}
