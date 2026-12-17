// /api/instagram/accounts/{id}/settings — an Instagram account's automation settings (igp-a, igp-b).
//   GET -> { settings: { instagramAccountId, ignoreThreadReplies?, ownerLimits?, usage? } }   any member.
//   PATCH { ignore_thread_replies?: boolean, dm_hourly_limit?, public_reply_hourly_limit?, public_reply_post_limit?,
//        public_reply_every_n?: whole number in OWNER_LIMIT_RANGES, or null for no limit } (at least one key)
//        -> { settings }   admin, Origin + CSRF, rate limited.
// A part whose switch is off is left out of the answer, and changing it answers 503.
// 400 invalid_request; 401 signed out; 403 below admin or no Origin/CSRF proof; 404 not_found (also another
// workspace's id); 409 disconnected; 429 rate limited; 503 while Instagram is off, or
// INSTAGRAM_IGNORE_THREAD_REPLIES_ENABLED and INSTAGRAM_OWNER_LIMITS_ENABLED both are.

import { NextResponse } from 'next/server';
import { z } from 'zod';
import { requireSession } from '@/lib/auth/session';
import { getAutomationSettings, updateAutomationSettings } from '@/lib/instagram/automation-settings';
import { instagramConfig, instagramIgnoreThreadRepliesEnabled, instagramOwnerLimitsEnabled } from '@/lib/instagram/config';
import { instagramErrorResponse, notEnabledResponse } from '@/lib/instagram/http';
import { OWNER_LIMIT_RANGES, type OwnerLimitKey } from '@/lib/instagram/owner-limits';
import { actorOf, adminMutation, isUuid, NO_STORE, readJson, routeError } from '../../../_lib/route';

export const runtime = 'nodejs';
type Context = { params: Promise<{ id: string }> };

const limit = (key: OwnerLimitKey) => z.number().int().min(OWNER_LIMIT_RANGES[key][0]).max(OWNER_LIMIT_RANGES[key][1]).nullable().optional();
const Body = z.object({
  ignore_thread_replies: z.boolean().optional(),
  dm_hourly_limit: limit('dmHourlyLimit'),
  public_reply_hourly_limit: limit('publicReplyHourlyLimit'),
  public_reply_post_limit: limit('publicReplyPostLimit'),
  public_reply_every_n: limit('publicReplyEveryN'),
}).strict().refine((value) => Object.keys(value).length > 0);

const off = () => !instagramConfig() || (!instagramIgnoreThreadRepliesEnabled() && !instagramOwnerLimitsEnabled());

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
    const settings = await updateAutomationSettings(actorOf(session), id, {
      ignoreThreadReplies: parsed.data.ignore_thread_replies,
      dmHourlyLimit: parsed.data.dm_hourly_limit,
      publicReplyHourlyLimit: parsed.data.public_reply_hourly_limit,
      publicReplyPostLimit: parsed.data.public_reply_post_limit,
      publicReplyEveryN: parsed.data.public_reply_every_n,
    });
    return NextResponse.json({ settings }, { headers: NO_STORE });
  } catch (error) {
    return routeError(error);
  }
}
