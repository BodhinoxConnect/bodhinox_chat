// DELETE /api/messenger/pages/{id} — admin. Disconnects a Page: its token is cleared, its chats stay (read-only).
// 200 { page }; 404 not_found (also another workspace's id, and while Messenger is off); 409 page_busy: try again.
import { NextResponse } from 'next/server';
import { messengerConfig } from '@/lib/messenger/config';
import { disconnectPage } from '@/lib/messenger/connection';
import { actorOf, adminMutation, NO_STORE, notHere, routeError } from '../../_lib/route';

export const runtime = 'nodejs';

export async function DELETE(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    if (!messengerConfig()) return notHere();
    const session = await adminMutation(request, 'messenger-disconnect');
    if (session instanceof NextResponse) return session;
    return NextResponse.json({ page: await disconnectPage(actorOf(session), (await context.params).id) }, { headers: NO_STORE });
  } catch (error) {
    return routeError(error);
  }
}
