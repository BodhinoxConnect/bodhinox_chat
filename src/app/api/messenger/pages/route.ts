// GET /api/messenger/pages — any member. The workspace's Facebook Pages, live ones first, never a token:
// { pages: MessengerPageView[] } (src/lib/messenger/connection.ts). Never calls Meta. 404 while Messenger is off.
import { NextResponse } from 'next/server';
import { requireSession } from '@/lib/auth/session';
import { messengerConfig } from '@/lib/messenger/config';
import { listPages } from '@/lib/messenger/connection';
import { actorOf, NO_STORE, notHere, routeError } from '../_lib/route';

export const runtime = 'nodejs';

export async function GET(request: Request) {
  try {
    if (!messengerConfig()) return notHere();
    return NextResponse.json({ pages: await listPages(actorOf(await requireSession(request))) }, { headers: NO_STORE });
  } catch (error) {
    return routeError(error);
  }
}
