// v2.0-b claim a ringing call. 404 on every method while WHATSAPP_CALLING_ENABLED is off.
// POST   /api/calls/[id]/claim  agent and up with calls.use and the number: 200 { sdp_offer, ice_servers } to exactly one
//        member at a time (a claim older than 15 s may be taken over) | 409 { code: 'claimed' | 'ended' } | 404.
//        The only response that ever carries the SDP offer.
// DELETE /api/calls/[id]/claim  give the claim back before answering: 200 { released }.
import { claimCall, releaseClaim } from '@/lib/calls/call-actions';
import { parseIceServers } from '@/lib/calls/ice';
import { callingEnabled } from '@/lib/whatsapp/calling/flag';
import { callGuard, callId, failure, json, memberOf, notFound, type Params } from '../../_lib/guard';

export async function POST(request: Request, { params }: Params) {
  if (!callingEnabled()) return notFound();
  try {
    const ctx = await callGuard(request);
    if (ctx instanceof Response) return ctx;
    const id = await callId(params);
    if (!id) return notFound();
    const { sdpOffer } = await claimCall(memberOf(ctx), id);
    return json({ sdp_offer: sdpOffer, ice_servers: parseIceServers() });
  } catch (error) {
    return failure(error);
  }
}

export async function DELETE(request: Request, { params }: Params) {
  if (!callingEnabled()) return notFound();
  try {
    const ctx = await callGuard(request);
    if (ctx instanceof Response) return ctx;
    const id = await callId(params);
    if (!id) return notFound();
    return json(await releaseClaim(memberOf(ctx), id));
  } catch (error) {
    return failure(error);
  }
}
