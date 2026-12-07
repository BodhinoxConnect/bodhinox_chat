// POST /api/support/conversations/[id]/csat - the thread's author (Origin + CSRF): { rating: 'good' |
//   'bad', comment? (1..500) } rates a handed-off thread once it is resolved or its ticket solved.
//   200 { thread }; 400 invalid; 404 (also a teammate's thread); 409 csat_not_open or csat_exists.

import { NextResponse } from 'next/server';
import { isSupportId, parseCsat } from '@/lib/support/support-input';
import { getSupportThread, NO_STORE, rateSupportConversation, SupportError, supportErrorResponse } from '@/lib/support/support';
import { supportMember } from '@/lib/support/routes';

export const runtime = 'nodejs';

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const ctx = await supportMember(request, { write: true });
    if (!isSupportId(id)) throw new SupportError('not_found');
    const input = parseCsat(await request.json().catch(() => null));
    if (!input) throw new SupportError('invalid');
    const thread = id.toLowerCase();
    await rateSupportConversation(ctx, thread, input);
    return NextResponse.json({ thread: await getSupportThread(ctx, thread) }, { headers: NO_STORE });
  } catch (error) {
    return supportErrorResponse(error);
  }
}
