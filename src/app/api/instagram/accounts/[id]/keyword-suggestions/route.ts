// POST /api/instagram/accounts/{id}/keyword-suggestions { mediaId } — v3.3-a, IG_COMMENT_MATCH_V2_ENABLED.
//   -> { words: string[] (at most 10, most used first), comments: number (how many were read, at most 200) }
// Admin, Origin + CSRF, 5 a minute per user (each one is up to 9 Instagram reads). Nothing is written, here or on
// Instagram, and no comment text is returned or logged.
// 400 invalid_request (also a post of another account); 401 signed out; 403 below admin or no Origin/CSRF proof;
// 404 not_found (also another workspace's id); 409 disconnected, token or comments permission; 429 rate limited;
// 502 meta_error; 503 while a switch is off.

import { NextResponse } from 'next/server';
import { z } from 'zod';
import { igCommentMatchV2Enabled, instagramConfig } from '@/lib/instagram/config';
import { instagramErrorResponse, notEnabledResponse } from '@/lib/instagram/http';
import { keywordSuggestions } from '@/lib/instagram/keyword-suggestions';
import { actorOf, adminMutation, isUuid, NO_STORE, readJson, routeError } from '../../../_lib/route';

export const runtime = 'nodejs';
type Context = { params: Promise<{ id: string }> };

const LIMIT = { limit: 5, windowMs: 60_000 };
const Body = z.object({ mediaId: z.string().regex(/^\d{1,32}$/) }).strict();

export async function POST(request: Request, context: Context) {
  try {
    if (!instagramConfig() || !igCommentMatchV2Enabled()) return notEnabledResponse();
    const session = await adminMutation(request, 'keywordSuggestions', LIMIT);
    if (session instanceof NextResponse) return session;
    const { id } = await context.params;
    if (!isUuid(id)) return instagramErrorResponse('not_found');
    const parsed = Body.safeParse(await readJson(request));
    if (!parsed.success) return instagramErrorResponse('invalid_request');
    return NextResponse.json(await keywordSuggestions(actorOf(session), id, parsed.data.mediaId), { headers: NO_STORE });
  } catch (error) {
    return routeError(error);
  }
}
