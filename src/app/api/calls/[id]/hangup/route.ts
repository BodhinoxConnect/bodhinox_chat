// v2.0-b hang up. 404 while WHATSAPP_CALLING_ENABLED is off.
// POST /api/calls/[id]/hangup  the member who answered: Meta is asked to end the call once and its terminate webhook
//      closes the row. 200 { status: 'ending' | 'released' | 'ended' } | 202 { status: 'uncertain' } (shown as
//      "still open on WhatsApp"; pressing End again is the manual retry) | 404.
//      Also sent with keepalive when the tab closes.
import { hangupCall } from '@/lib/calls/call-actions';
import { callingEnabled } from '@/lib/whatsapp/calling/flag';
import { callGuard, callId, failure, json, memberOf, notFound, type Params } from '../../_lib/guard';

export async function POST(request: Request, { params }: Params) {
  if (!callingEnabled()) return notFound();
  try {
    const ctx = await callGuard(request);
    if (ctx instanceof Response) return ctx;
    const id = await callId(params);
    if (!id) return notFound();
    const result = await hangupCall(memberOf(ctx), id);
    return json(result, result.status === 'uncertain' ? 202 : 200);
  } catch (error) {
    return failure(error);
  }
}
