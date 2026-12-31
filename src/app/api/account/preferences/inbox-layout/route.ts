// GET /api/account/preferences/inbox-layout (A03, 216) — how the signed-in member arranged the inbox.
//   200 { layout: InboxLayout | null } (null: never chosen, the standard inbox).
// PUT /api/account/preferences/inbox-layout — { layout }, the whole layout, or null for the standard inbox. 200 { layout } as
//   stored (unknown sections and cards are left out); 400 invalid_layout; 413 layout_too_large (over 4 KB).
// 404 not_found while INBOX_FIND_TOOLS_ENABLED is off. Any member (viewer and up) reads and saves only their own: the member
// comes from the session, and RLS limits writes to their own row. CSRF/mutation origin is enforced by src/proxy.ts.

import { NextResponse } from 'next/server';

import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account';
import { tenantOf } from '@/lib/audience/http';
import { readJsonBody } from '@/lib/data/body';
import { ContractError } from '@/lib/data/contracts';
import { findToolsEnabled } from '@/lib/inbox/find-tools';
import { MAX_LAYOUT_BYTES, parseInboxLayout } from '@/lib/inbox/inbox-layout';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { getInboxLayout, saveInboxLayout } from '@/lib/settings/member-preferences';

const PRIVATE = { 'Cache-Control': 'private, no-store' };
const refuse = (code: string, status: number) => NextResponse.json({ error: code, code }, { status, headers: PRIVATE });

export async function GET() {
  if (!findToolsEnabled()) return NextResponse.json({ error: 'not_found' }, { status: 404, headers: PRIVATE });
  try {
    const ctx = await getCurrentAccount();
    return NextResponse.json({ layout: await getInboxLayout(tenantOf(ctx)) }, { headers: PRIVATE });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function PUT(request: Request) {
  if (!findToolsEnabled()) return NextResponse.json({ error: 'not_found' }, { status: 404, headers: PRIVATE });
  try {
    const ctx = await getCurrentAccount();
    const limit = await checkRateLimit(`preferences:inbox-layout:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    const body = await readJsonBody(request, MAX_LAYOUT_BYTES) as { layout?: unknown } | null;
    const keys = body && typeof body === 'object' && !Array.isArray(body) ? Object.keys(body) : [];
    if (keys.length !== 1 || keys[0] !== 'layout') return refuse('invalid_layout', 400);
    const layout = body!.layout === null ? null : parseInboxLayout(body!.layout);
    if (body!.layout !== null && !layout) return refuse('invalid_layout', 400);
    return NextResponse.json({ layout: await saveInboxLayout(tenantOf(ctx), layout) }, { headers: PRIVATE });
  } catch (error) {
    if (error instanceof ContractError) return error.status === 413 ? refuse('layout_too_large', 413) : refuse('invalid_layout', 400);
    return toErrorResponse(error);
  }
}
