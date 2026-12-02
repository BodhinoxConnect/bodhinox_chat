// POST /api/instagram/unified/start { page?: boolean } — admin. Starts Instagram
// API with Unified Login: answers { url } (the Facebook Login for Business dialog
// for the configuration, or with page:true Meta's Page workaround configuration)
// and sets the signed, httpOnly, SameSite=Lax state cookie the callback checks.
// 503 instagram_not_enabled until INSTAGRAM_UNIFIED_CONFIG_ID is configured;
// 402 when the plan lacks Instagram; 400 invalid_request (also page:true without
// the Page configuration); 429 rate limited.

import { NextResponse } from 'next/server';
import { z } from 'zod';
import { appOrigin } from '@/lib/auth/csrf';
import { unifiedLoginConfig } from '@/lib/instagram/config';
import { instagramErrorResponse, notEnabledResponse } from '@/lib/instagram/http';
import { startUnifiedLogin, UNIFIED_COOKIE_PATH, UNIFIED_STATE_COOKIE, UNIFIED_TTL_MS } from '@/lib/instagram/unified-login';
import { demoWorkspaceResponse, isDemoWorkspace } from '@/lib/platform/demo';
import { actorOf, adminMutation, NO_STORE, readJson, routeError } from '../../_lib/route';

export const runtime = 'nodejs';
/** Each attempt opens a Facebook consent page; a few per hour per user is plenty. */
const START_LIMIT = { limit: 10, windowMs: 60 * 60_000 };
const Body = z.object({ page: z.boolean().optional() }).strict();

export async function POST(request: Request) {
  try {
    if (!unifiedLoginConfig()) return notEnabledResponse();
    const session = await adminMutation(request, 'unified-start', START_LIMIT);
    if (session instanceof NextResponse) return session;
    // The demo workspace never connects a channel (it must not message real people).
    if (await isDemoWorkspace(actorOf(session))) return demoWorkspaceResponse();
    const parsed = Body.safeParse(await readJson(request));
    if (!parsed.success) return instagramErrorResponse('invalid_request');
    const { url, stateCookie } = await startUnifiedLogin(actorOf(session), { page: parsed.data.page === true });
    const response = NextResponse.json({ url }, { headers: NO_STORE });
    response.cookies.set(UNIFIED_STATE_COOKIE, stateCookie, {
      httpOnly: true,
      secure: appOrigin().startsWith('https:'),
      // The callback is a top-level navigation from Facebook, which Lax allows.
      sameSite: 'lax',
      path: UNIFIED_COOKIE_PATH,
      maxAge: Math.floor(UNIFIED_TTL_MS / 1000),
    });
    return response;
  } catch (error) {
    return routeError(error);
  }
}
