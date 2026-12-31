// POST /api/meta-ads/connect { accessToken } — admin. Checks the Facebook Login
// for Business popup's user token belongs to this app, makes it long-lived and
// stores the workspace's pending connection (the encrypted token is never
// returned). 200 { connection }.
// 503 meta_ads_not_enabled (before anything else), 400 invalid_request,
// 409 already_connected, 409 token_invalid, 429 rate limited, 502 meta_error.

import { NextResponse } from 'next/server';
import { z } from 'zod';
import { assertMutation, requireSession } from '@/lib/auth/session';
import { metaAdsConfig } from '@/lib/meta-ads/config';
import { metaAdsConnectLimit, metaAdsConnectRefusal } from '@/lib/meta-ads/connect-checks';
import { startConnection } from '@/lib/meta-ads/connection';
import { actorOf, metaAdsErrorResponse, metaAdsRouteError, notEnabledResponse, NO_STORE } from '@/lib/meta-ads/http';

export const runtime = 'nodejs';
const Body = z.object({ accessToken: z.string().trim().min(1).max(4096) }).strict();

export async function POST(request: Request) {
  try {
    if (!metaAdsConfig()) return notEnabledResponse();
    const session = await requireSession(request);
    await assertMutation(request, session);
    const actor = actorOf(session);
    const refused = (await metaAdsConnectRefusal(actor)) ?? (await metaAdsConnectLimit(actor));
    if (refused) return refused;
    const parsed = Body.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return metaAdsErrorResponse('invalid_request');
    const connection = await startConnection(actor, parsed.data.accessToken);
    return NextResponse.json({ connection }, { headers: NO_STORE });
  } catch (error) {
    return metaAdsRouteError(error);
  }
}
