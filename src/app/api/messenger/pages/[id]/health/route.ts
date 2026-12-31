// POST /api/messenger/pages/{id}/health — admin ("Check now"). Asks Meta whether the Page's token still works and what it
// may do, and saves active, token_invalid or permission_missing. 200 { page }; 404 not_found; 429 rate_limited (ours or
// Meta's); 502 meta_error (nothing changed); 404 while Messenger is off.
import { NextResponse } from 'next/server';
import { messengerConfig } from '@/lib/messenger/config';
import { checkPage } from '@/lib/messenger/connection';
import { actorOf, adminMutation, NO_STORE, notHere, routeError } from '../../../_lib/route';

export const runtime = 'nodejs';
const HEALTH_LIMIT = { limit: 6, windowMs: 60_000 };

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    if (!messengerConfig()) return notHere();
    const session = await adminMutation(request, 'messenger-health', HEALTH_LIMIT);
    if (session instanceof NextResponse) return session;
    return NextResponse.json({ page: await checkPage(actorOf(session), (await context.params).id) }, { headers: NO_STORE });
  } catch (error) {
    return routeError(error);
  }
}
