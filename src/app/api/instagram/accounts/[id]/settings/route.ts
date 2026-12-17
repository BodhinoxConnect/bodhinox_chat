// /api/instagram/accounts/{id}/settings — an Instagram account's automation settings (igp-a).
//   GET -> { settings: { instagramAccountId, ignoreThreadReplies } }   any member.
//   PATCH { ignore_thread_replies?: boolean } (at least one key) -> { settings }
//        admin, Origin + CSRF, rate limited.
// 400 invalid_request; 401 signed out; 403 below admin or no Origin/CSRF proof; 404 not_found (also another
// workspace's id); 409 disconnected; 429 rate limited; 503 while Instagram or
// INSTAGRAM_IGNORE_THREAD_REPLIES_ENABLED is off.

import { NextResponse } from 'next/server';
import { z } from 'zod';
import { requireSession } from '@/lib/auth/session';
import { getAutomationSettings, updateAutomationSettings } from '@/lib/instagram/automation-settings';
import { instagramConfig, instagramIgnoreThreadRepliesEnabled } from '@/lib/instagram/config';
import { instagramErrorResponse, notEnabledResponse } from '@/lib/instagram/http';
import { actorOf, adminMutation, isUuid, NO_STORE, readJson, routeError } from '../../../_lib/route';

export const runtime = 'nodejs';
type Context = { params: Promise<{ id: string }> };

const Body = z.object({ ignore_thread_replies: z.boolean().optional() }).strict().refine((value) => Object.keys(value).length > 0);

const off = () => !instagramConfig() || !instagramIgnoreThreadRepliesEnabled();

export async function GET(request: Request, context: Context) {
  try {
    if (off()) return notEnabledResponse();
    const session = await requireSession(request);
    const { id } = await context.params;
    if (!isUuid(id)) return instagramErrorResponse('not_found');
    return NextResponse.json({ settings: await getAutomationSettings(actorOf(session), id) }, { headers: NO_STORE });
  } catch (error) {
    return routeError(error);
  }
}

export async function PATCH(request: Request, context: Context) {
  try {
    if (off()) return notEnabledResponse();
    const session = await adminMutation(request, 'automationSettings');
    if (session instanceof NextResponse) return session;
    const { id } = await context.params;
    if (!isUuid(id)) return instagramErrorResponse('not_found');
    const parsed = Body.safeParse(await readJson(request));
    if (!parsed.success) return instagramErrorResponse('invalid_request');
    const settings = await updateAutomationSettings(actorOf(session), id, { ignoreThreadReplies: parsed.data.ignore_thread_replies });
    return NextResponse.json({ settings }, { headers: NO_STORE });
  } catch (error) {
    return routeError(error);
  }
}
