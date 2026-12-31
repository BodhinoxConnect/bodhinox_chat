// POST /api/messenger/start {} — admin. Starts the Facebook login that shares Pages: { url } and the signed, httpOnly
// state cookie the callback checks. 402 plan_limit when the plan lacks Messenger; 404 while Messenger is off.
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { messengerConfig } from '@/lib/messenger/config';
import { MESSENGER_STATE_COOKIE, startLogin } from '@/lib/messenger/connection';
import { demoWorkspaceResponse, isDemoWorkspace } from '@/lib/platform/demo';
import { actorOf, adminMutation, errorAnswer, NO_STORE, notHere, readJson, routeError, setLoginCookie } from '../_lib/route';

export const runtime = 'nodejs';
const START_LIMIT = { limit: 10, windowMs: 60 * 60_000 };
const Body = z.object({}).strict();

export async function POST(request: Request) {
  try {
    if (!messengerConfig()) return notHere();
    const session = await adminMutation(request, 'messenger-start', START_LIMIT);
    if (session instanceof NextResponse) return session;
    // The demo workspace never connects a channel (it must not message real people).
    if (await isDemoWorkspace(actorOf(session))) return demoWorkspaceResponse();
    if (!Body.safeParse(await readJson(request)).success) return errorAnswer('invalid_request');
    const { url, stateCookie } = await startLogin(actorOf(session));
    const response = NextResponse.json({ url }, { headers: NO_STORE });
    setLoginCookie(response, MESSENGER_STATE_COOKIE, stateCookie);
    return response;
  } catch (error) {
    return routeError(error);
  }
}
