// GET /api/account/preferences/inbox-sort (A01) — the signed-in member's own sort of the chat list.
//   200 { sort: 'newest' | 'oldest' | 'waiting' | 'open' | null } (null: never chosen, newest first).
// PUT /api/account/preferences/inbox-sort — { sort }. 200 { sort }; 400 invalid_sort.
// 404 not_found while INBOX_CHAT_TOOLS_ENABLED is off. Any member (viewer and up) reads and saves only their own choice: the
// member comes from the session, and RLS limits writes to their own row. CSRF/mutation origin is enforced by src/proxy.ts.

import { NextResponse } from 'next/server';

import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account';
import { tenantOf } from '@/lib/audience/http';
import { chatToolsEnabled } from '@/lib/inbox/chat-tools-flag';
import { isListSort } from '@/lib/inbox/inbox-filters';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { getInboxSort, saveInboxSort } from '@/lib/settings/member-preferences';

const PRIVATE = { 'Cache-Control': 'private, no-store' };

export async function GET() {
  if (!chatToolsEnabled()) return NextResponse.json({ error: 'not_found' }, { status: 404, headers: PRIVATE });
  try {
    const ctx = await getCurrentAccount();
    return NextResponse.json({ sort: await getInboxSort(tenantOf(ctx)) }, { headers: PRIVATE });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function PUT(request: Request) {
  if (!chatToolsEnabled()) return NextResponse.json({ error: 'not_found' }, { status: 404, headers: PRIVATE });
  try {
    const ctx = await getCurrentAccount();
    const limit = await checkRateLimit(`preferences:inbox-sort:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    const body = (await request.json().catch(() => null)) as { sort?: unknown } | null;
    const keys = body && typeof body === 'object' && !Array.isArray(body) ? Object.keys(body) : null;
    const sort = keys?.length === 1 && keys[0] === 'sort' && isListSort(body!.sort) ? body!.sort : null;
    if (!sort) return NextResponse.json({ error: 'invalid_sort', code: 'invalid_sort' }, { status: 400 });
    return NextResponse.json({ sort: await saveInboxSort(tenantOf(ctx), sort) }, { headers: PRIVATE });
  } catch (error) {
    return toErrorResponse(error);
  }
}
