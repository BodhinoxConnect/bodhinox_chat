// GET /api/support/conversations/[id] - a thread the member may see: { conversation, messages }.
//   Another member's thread (below admin) or another workspace's is 404.
// PATCH /api/support/conversations/[id] - the thread's author (Origin + CSRF): { action, topic? }:
//   'seen' clears the unread dot, 'handoff' passes the thread to the Bodhinox team ("Talk to a
//   person"; topic question | broken | billing | idea picks the support queue), 'resolve' closes it.
//   200 { thread }; 400 invalid; 404 (also a teammate's thread, and while Khaga Support is off).

import { NextResponse } from 'next/server';
import { isSupportId, parseMemberAction } from '@/lib/support/support-input';
import {
  getSupportThread, handOffSupportConversation, markSupportSeen, NO_STORE, resolveSupportConversation, SupportError, supportErrorResponse,
} from '@/lib/support/support';
import { supportMember } from '@/lib/support/routes';

export const runtime = 'nodejs';
type Params = { params: Promise<{ id: string }> };

export async function GET(request: Request, { params }: Params) {
  try {
    const { id } = await params;
    const ctx = await supportMember(request);
    if (!isSupportId(id)) throw new SupportError('not_found');
    return NextResponse.json(await getSupportThread(ctx, id.toLowerCase()), { headers: NO_STORE });
  } catch (error) {
    return supportErrorResponse(error);
  }
}

export async function PATCH(request: Request, { params }: Params) {
  try {
    const { id } = await params;
    const ctx = await supportMember(request, { write: true });
    if (!isSupportId(id)) throw new SupportError('not_found');
    const action = parseMemberAction(await request.json().catch(() => null));
    if (!action) throw new SupportError('invalid');
    const thread = id.toLowerCase();
    if (action.action === 'seen') await markSupportSeen(ctx, thread);
    else if (action.action === 'handoff') await handOffSupportConversation(ctx, thread, action.topic);
    else await resolveSupportConversation(ctx, thread);
    return NextResponse.json({ thread: await getSupportThread(ctx, thread) }, { headers: NO_STORE });
  } catch (error) {
    return supportErrorResponse(error);
  }
}
