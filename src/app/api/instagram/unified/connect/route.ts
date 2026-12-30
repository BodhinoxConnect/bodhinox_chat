// POST /api/instagram/unified/connect { instagramUserId } — admin. Connects one of
// the Instagram accounts shared through the Unified Login waiting for a choice:
// the id must be in the list Meta returned (sealed in the cookie), never taken
// from the client alone. Answers { instagramAccountId } and clears the sealed
// cookie. 503 instagram_not_enabled; 400 state_mismatch when the sealed cookie is
// missing or expired; 404 not_found for an account the login did not share; 409
// account_in_use; 402 limit_reached. No token in the response.
// { instagramUserIds } (1 to 20 different ids, IG_MULTI_CONNECT_ENABLED; 400 while it
// is off) connects several, one by one, and answers 200 { results } with an outcome
// per account, also when some failed. The sealed cookie then stays only while one of
// them can be tried again.

import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { z } from 'zod';
import { appOrigin } from '@/lib/auth/csrf';
import { igMultiConnectEnabled, unifiedLoginConfig } from '@/lib/instagram/config';
import { RETRYABLE_CONNECT_CODES } from '@/lib/instagram/errors';
import { instagramErrorResponse, notEnabledResponse } from '@/lib/instagram/http';
import {
  connectUnifiedAccount, connectUnifiedAccounts, MAX_CHOICES, UNIFIED_COOKIE_PATH, UNIFIED_PICK_COOKIE,
} from '@/lib/instagram/unified-login';
import { demoWorkspaceResponse, isDemoWorkspace } from '@/lib/platform/demo';
import { actorOf, adminMutation, NO_STORE, readJson, routeError } from '../../_lib/route';

export const runtime = 'nodejs';
const CONNECT_LIMIT = { limit: 10, windowMs: 60 * 60_000 };
const InstagramUserId = z.string().regex(/^\d{1,32}$/);
const One = z.object({ instagramUserId: InstagramUserId }).strict();
const Many = z.object({
  instagramUserIds: z.array(InstagramUserId).min(1).max(MAX_CHOICES).refine((ids) => new Set(ids).size === ids.length),
}).strict();

export async function POST(request: Request) {
  try {
    if (!unifiedLoginConfig()) return notEnabledResponse();
    const session = await adminMutation(request, 'unified-connect', CONNECT_LIMIT);
    if (session instanceof NextResponse) return session;
    // The demo workspace never connects a channel (it must not message real people).
    if (await isDemoWorkspace(actorOf(session))) return demoWorkspaceResponse();
    const parsed = (igMultiConnectEnabled() ? z.union([One, Many]) : One).safeParse(await readJson(request));
    if (!parsed.success) return instagramErrorResponse('invalid_request');
    const pickCookie = (await cookies()).get(UNIFIED_PICK_COOKIE)?.value ?? null;
    let response: NextResponse;
    if ('instagramUserIds' in parsed.data) {
      const results = await connectUnifiedAccounts(actorOf(session), { pickCookie, instagramUserIds: parsed.data.instagramUserIds });
      response = NextResponse.json({ results }, { headers: NO_STORE });
      if (results.some((result) => !result.ok && RETRYABLE_CONNECT_CODES.has(result.code))) return response;
    } else {
      const result = await connectUnifiedAccount(actorOf(session), { pickCookie, instagramUserId: parsed.data.instagramUserId });
      response = NextResponse.json(result, { headers: NO_STORE });
    }
    response.cookies.set(UNIFIED_PICK_COOKIE, '', {
      path: UNIFIED_COOKIE_PATH, maxAge: 0, httpOnly: true, sameSite: 'lax', secure: appOrigin().startsWith('https:'),
    });
    return response;
  } catch (error) {
    return routeError(error);
  }
}
