// /api/instagram/accounts/{id}/settings — an Instagram account's automation settings (igp-a, igp-b, igp-e, fix-d, v3.3-a).
//   GET -> { settings: { instagramAccountId, ignoreThreadReplies?, ownerLimits?, usage?, autoHide?, publicReplyMinWordings? } }   any member.
//   PATCH { ignore_thread_replies?: boolean, dm_hourly_limit?, public_reply_hourly_limit?, public_reply_post_limit?,
//        public_reply_every_n?: whole number in OWNER_LIMIT_RANGES, or null for no limit, auto_hide_links?: boolean,
//        auto_hide_words?: at most 100 words or phrases of 2 to 40 characters, auto_hide_ai_spam?: boolean,
//        auto_hide_hourly_limit?: whole number in AUTO_HIDE_HOURLY_RANGE (never null: there is always a limit),
//        public_reply_min_wordings?: 1 to 5 (1 = no rule) } (at least one key)
//        -> { settings }   admin, Origin + CSRF, rate limited.
// A part whose switch is off is left out of the answer, and changing it answers 503.
// 400 invalid_request; 401 signed out; 403 below admin or no Origin/CSRF proof; 404 not_found (also another
// workspace's id); 409 disconnected; 429 rate limited; 503 while Instagram is off, or
// INSTAGRAM_IGNORE_THREAD_REPLIES_ENABLED, INSTAGRAM_OWNER_LIMITS_ENABLED, INSTAGRAM_COMMENT_AUTO_HIDE_ENABLED and IG_PUBLIC_REPLY_V2_ENABLED all are.

import { NextResponse } from 'next/server';
import { z } from 'zod';
import { requireSession } from '@/lib/auth/session';
import { IG_TRIGGER_LIMITS } from '@/lib/flows/types';
import { automationSettingsOn, getAutomationSettings, updateAutomationSettings } from '@/lib/instagram/automation-settings';
import { instagramErrorResponse, notEnabledResponse } from '@/lib/instagram/http';
import { AUTO_HIDE_HOURLY_RANGE, OWNER_LIMIT_RANGES, type OwnerLimitKey } from '@/lib/instagram/owner-limits';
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
  auto_hide_links: z.boolean().optional(),
  // A transport bound only: the exact rules (100 words, their length) apply after normalising (normalizeBlockedWords).
  auto_hide_words: z.array(z.string().max(200)).max(1000).optional(),
  auto_hide_ai_spam: z.boolean().optional(),
  auto_hide_hourly_limit: z.number().int().min(AUTO_HIDE_HOURLY_RANGE[0]).max(AUTO_HIDE_HOURLY_RANGE[1]).optional(),
  public_reply_min_wordings: z.number().int().min(1).max(IG_TRIGGER_LIMITS.publicRepliesV2).optional(),
}).strict().refine((value) => Object.keys(value).length > 0);

export async function GET(request: Request, context: Context) {
  try {
    if (!automationSettingsOn()) return notEnabledResponse();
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
    if (!automationSettingsOn()) return notEnabledResponse();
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
      autoHideLinks: parsed.data.auto_hide_links,
      autoHideWords: parsed.data.auto_hide_words,
      autoHideAiSpam: parsed.data.auto_hide_ai_spam,
      autoHideHourlyLimit: parsed.data.auto_hide_hourly_limit,
      publicReplyMinWordings: parsed.data.public_reply_min_wordings,
    });
    return NextResponse.json({ settings }, { headers: NO_STORE });
  } catch (error) {
    return routeError(error);
  }
}
