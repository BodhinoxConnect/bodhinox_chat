// POST /api/messenger/connect { pageIds: string[] (1 to 10 Facebook Page ids) } — admin. Connects or reconnects the chosen
// Pages: 200 { connected: [{ id, pageId }], failed: [{ pageId, code }] } when at least one was connected. When none was:
// the status and code of the first failure, with the same `failed`. The sealed sign-in ends once every Page is connected;
// until then a failed Page can be tried again. No token in the answer. 404 while Messenger is off.
import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { z } from 'zod';
import { messengerConfig } from '@/lib/messenger/config';
import { connectPages, MAX_PAGES_PER_CONNECT, MESSENGER_PICK_COOKIE } from '@/lib/messenger/connection';
import { demoWorkspaceResponse, isDemoWorkspace } from '@/lib/platform/demo';
import {
  actorOf, adminMutation, errorAnswer, NO_STORE, notHere, planAnswer, readJson, routeError, setLoginCookie,
} from '../_lib/route';

export const runtime = 'nodejs';
const CONNECT_LIMIT = { limit: 10, windowMs: 60 * 60_000 };
const Body = z.object({ pageIds: z.array(z.string().regex(/^\d{1,32}$/)).min(1).max(MAX_PAGES_PER_CONNECT) }).strict();

export async function POST(request: Request) {
  try {
    if (!messengerConfig()) return notHere();
    const session = await adminMutation(request, 'messenger-connect', CONNECT_LIMIT);
    if (session instanceof NextResponse) return session;
    // The demo workspace never connects a channel (it must not message real people).
    if (await isDemoWorkspace(actorOf(session))) return demoWorkspaceResponse();
    const parsed = Body.safeParse(await readJson(request));
    if (!parsed.success) return errorAnswer('invalid_request');
    const { connected, failed } = await connectPages(actorOf(session), {
      pickCookie: (await cookies()).get(MESSENGER_PICK_COOKIE)?.value ?? null, pageIds: parsed.data.pageIds,
    });
    if (!connected.length) {
      const { code } = failed[0];
      return code === 'plan_limit' ? planAnswer(undefined, { failed }) : errorAnswer(code, { failed });
    }
    const response = NextResponse.json({ connected, failed }, { headers: NO_STORE });
    if (!failed.length) setLoginCookie(response, MESSENGER_PICK_COOKIE, null);
    return response;
  } catch (error) {
    return routeError(error);
  }
}
