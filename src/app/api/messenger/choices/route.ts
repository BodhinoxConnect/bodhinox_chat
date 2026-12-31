// POST /api/messenger/choices {} — admin. The Pages shared in the login: { pages: [{ pageId, name, connectable,
// missingTasks }] }, from Meta's list for the sealed token; no token in the answer. A POST because it calls Meta with a
// stored token. 400 state_mismatch when the sign-in is missing or older than 10 minutes; 404 while Messenger is off.
import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { z } from 'zod';
import { messengerConfig } from '@/lib/messenger/config';
import { listChoices, MESSENGER_PICK_COOKIE } from '@/lib/messenger/connection';
import { actorOf, adminMutation, errorAnswer, NO_STORE, notHere, readJson, routeError } from '../_lib/route';

export const runtime = 'nodejs';
const CHOICES_LIMIT = { limit: 20, windowMs: 60 * 60_000 };
const Body = z.object({}).strict();

export async function POST(request: Request) {
  try {
    if (!messengerConfig()) return notHere();
    const session = await adminMutation(request, 'messenger-choices', CHOICES_LIMIT);
    if (session instanceof NextResponse) return session;
    if (!Body.safeParse(await readJson(request)).success) return errorAnswer('invalid_request');
    const pages = await listChoices(actorOf(session), (await cookies()).get(MESSENGER_PICK_COOKIE)?.value ?? null);
    return NextResponse.json({ pages }, { headers: NO_STORE });
  } catch (error) {
    return routeError(error);
  }
}
