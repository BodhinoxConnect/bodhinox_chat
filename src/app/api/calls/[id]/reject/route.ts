// v2.0-b decline a ringing call. 404 while WHATSAPP_CALLING_ENABLED is off.
// POST /api/calls/[id]/reject  agent and up with calls.use and the number: the call is recorded as rejected (audited)
//      before Meta is asked once: 200 { status: 'rejected', meta: 'ok' | 'refused' | 'uncertain' | 'skipped' } |
//      409 { code: 'claimed' | 'ended' } | 404.
import { rejectCall } from '@/lib/calls/call-actions';
import { callingEnabled } from '@/lib/whatsapp/calling/flag';
import { callGuard, callId, failure, json, memberOf, notFound, type Params } from '../../_lib/guard';

export async function POST(request: Request, { params }: Params) {
  if (!callingEnabled()) return notFound();
  try {
    const ctx = await callGuard(request);
    if (ctx instanceof Response) return ctx;
    const id = await callId(params);
    if (!id) return notFound();
    return json(await rejectCall(memberOf(ctx), id));
  } catch (error) {
    return failure(error);
  }
}
