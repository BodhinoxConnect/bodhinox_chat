// ============================================================
// /api/lists — static contact lists (lib/audience/lists).
//   GET  — list with member counts (any member); `audience_tools: true` beside it while AUDIENCE_TOOLS_ENABLED
//          (v3.1-b) is on, for agents and above. No such key otherwise.
//   POST — create { name } (agent+; RLS enforces it too)
// ============================================================

import { NextResponse } from 'next/server';

import { getCurrentAccount, requireRole } from '@/lib/auth/account';
import { audienceError, tenantOf } from '@/lib/audience/http';
import { createList, listLists } from '@/lib/audience/lists';
import { audienceToolsEnabled } from '@/lib/audience/tools-flag';
import { hasMinRole } from '@/lib/auth/roles';

export async function GET() {
  try {
    const ctx = await getCurrentAccount();
    const tools = audienceToolsEnabled() && hasMinRole(ctx.role, 'agent');
    return NextResponse.json({ lists: await listLists(tenantOf(ctx)), ...(tools && { audience_tools: true }) });
  } catch (err) {
    return audienceError(err);
  }
}

export async function POST(request: Request) {
  try {
    const ctx = await requireRole('agent');
    const list = await createList(tenantOf(ctx), await request.json().catch(() => null));
    return NextResponse.json({ list }, { status: 201 });
  } catch (err) {
    return audienceError(err);
  }
}
