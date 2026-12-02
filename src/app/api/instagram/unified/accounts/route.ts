// POST /api/instagram/unified/accounts — admin. The Instagram accounts shared
// through the Unified Login that is waiting for a choice: { accounts:
// [{ instagramUserId, username }] }, read from the sealed cookie the callback set
// (no Meta call; the token never leaves the server). A POST with the same
// Origin/CSRF proof as the other connect steps. 400 state_mismatch when the
// sealed cookie is missing, expired or someone else's.

import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { z } from 'zod';
import { unifiedLoginConfig } from '@/lib/instagram/config';
import { instagramErrorResponse, notEnabledResponse } from '@/lib/instagram/http';
import { listUnifiedChoices, UNIFIED_PICK_COOKIE } from '@/lib/instagram/unified-login';
import { actorOf, adminMutation, NO_STORE, readJson, routeError } from '../../_lib/route';

export const runtime = 'nodejs';
const ACCOUNTS_LIMIT = { limit: 30, windowMs: 60 * 60_000 };
const Body = z.object({}).strict();

export async function POST(request: Request) {
  try {
    if (!unifiedLoginConfig()) return notEnabledResponse();
    const session = await adminMutation(request, 'unified-accounts', ACCOUNTS_LIMIT);
    if (session instanceof NextResponse) return session;
    if (!Body.safeParse(await readJson(request)).success) return instagramErrorResponse('invalid_request');
    const accounts = listUnifiedChoices(actorOf(session), (await cookies()).get(UNIFIED_PICK_COOKIE)?.value ?? null);
    return NextResponse.json({ accounts }, { headers: NO_STORE });
  } catch (error) {
    return routeError(error);
  }
}
