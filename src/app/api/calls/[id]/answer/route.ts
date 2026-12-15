// v2.0-b answer a claimed call. 404 while WHATSAPP_CALLING_ENABLED is off.
// POST /api/calls/[id]/answer { sdp }  the claimer only: the answer is recorded before Meta is asked to accept, once.
//      200 { status: 'accepted', accepted_at } | 200 { status: 'ended' } | 202 { status: 'uncertain' } (never re-sent;
//      the terminate webhook or the sweep settles it) | 400 { code: 'invalid' } |
//      409 { code: 'not_claimed' | 'already_answering' | 'refused' | 'disconnected' | 'ended', meta_error_code? } | 404.
import { z } from 'zod';

import { answerCall } from '@/lib/calls/call-actions';
import { isValidSdpAnswer, MAX_SDP_LENGTH } from '@/lib/calls/sdp';
import { callingEnabled } from '@/lib/whatsapp/calling/flag';
import { callGuard, callId, failure, json, memberOf, notFound, type Params } from '../../_lib/guard';

const bodySchema = z.object({ sdp: z.string().min(1).max(MAX_SDP_LENGTH) }).strict();

export async function POST(request: Request, { params }: Params) {
  if (!callingEnabled()) return notFound();
  try {
    const ctx = await callGuard(request);
    if (ctx instanceof Response) return ctx;
    const id = await callId(params);
    if (!id) return notFound();
    const parsed = bodySchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success || !isValidSdpAnswer(parsed.data.sdp)) return json({ error: 'invalid', code: 'invalid' }, 400);
    const result = await answerCall(memberOf(ctx), id, parsed.data.sdp);
    if (result.status === 'accepted') return json({ status: 'accepted', accepted_at: result.acceptedAt.toISOString() });
    return json({ status: result.status }, result.status === 'uncertain' ? 202 : 200);
  } catch (error) {
    return failure(error);
  }
}
