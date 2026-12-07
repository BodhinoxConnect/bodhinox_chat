// GET /api/support/conversations - any member: { conversations, unread }. A member sees the Khaga
//   Support threads they started; owners and admins also see their teammates' (read only).
// POST /api/support/conversations - any member (Origin + CSRF): { message (1..2000), annotations?
//   (up to 30 page notes, plan §6.2 shape), attachmentIds? (up to 5 of the member's draft files), draftIds?
//   (saved page notes, which become annotations), clientRef? (uuid) } starts a thread with Khaga, who
//   answers from the help articles before this returns. 201 { id, thread }; a retried clientRef
//   returns the same thread (200). 400 invalid; 429 rate limited.

import { NextResponse } from 'next/server';
import { parseMemberMessage } from '@/lib/support/support-input';
import {
  getSupportThread, listSupportConversations, NO_STORE, startSupportConversation, SupportError, supportErrorResponse,
} from '@/lib/support/support';
import { khagaTurn, supportMember } from '@/lib/support/routes';

export const runtime = 'nodejs';

export async function GET(request: Request) {
  try {
    const ctx = await supportMember(request);
    return NextResponse.json(await listSupportConversations(ctx), { headers: NO_STORE });
  } catch (error) {
    return supportErrorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    const ctx = await supportMember(request, { write: true });
    const input = parseMemberMessage(await request.json().catch(() => null));
    if (!input) throw new SupportError('invalid');
    const { id, duplicate } = await startSupportConversation(ctx, input);
    if (!duplicate) await khagaTurn(ctx, id);
    return NextResponse.json({ id, thread: await getSupportThread(ctx, id) }, { status: duplicate ? 200 : 201, headers: NO_STORE });
  } catch (error) {
    return supportErrorResponse(error);
  }
}
