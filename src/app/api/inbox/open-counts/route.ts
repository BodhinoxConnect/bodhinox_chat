// GET /api/inbox/open-counts (A03, 207) — how many open chats each member has, for the assign menus. Agents and above.
//   200 { members: [{ user_id, open, limit }] }, every member of the workspace. open is the number automatic assignment
//   counts (openCounts: any status but closed, no spam), also chats the caller may not see; limit is null without one.
//   Numbers only, never which chats.
// 403 for a viewer; 404 not_found while INBOX_FIND_TOOLS_ENABLED is off.

import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { tenantOf } from '@/lib/audience/http';
import { withTenant } from '@/lib/db/tenant';
import { findToolsEnabled } from '@/lib/inbox/find-tools';
import { openCounts } from '@/lib/inbox/routing';

const PRIVATE = { 'Cache-Control': 'private, no-store' };

export async function GET() {
  if (!findToolsEnabled()) return NextResponse.json({ error: 'not_found', code: 'not_found' }, { status: 404, headers: PRIVATE });
  try {
    const ctx = await requireRole('agent');
    const members = await withTenant(tenantOf(ctx), async (tx) => {
      const rows = await tx.$queryRaw<{ user_id: string; limit: number | null }[]>`
        SELECT user_id::text AS user_id, max_open_conversations AS limit FROM account_memberships
        WHERE account_id=${ctx.accountId}::uuid ORDER BY user_id`;
      const open = await openCounts(tx, ctx.accountId, rows.map((row) => row.user_id));
      return rows.map((row) => ({ user_id: row.user_id, open: open.get(row.user_id) ?? 0, limit: row.limit }));
    });
    return NextResponse.json({ members }, { headers: PRIVATE });
  } catch (error) {
    return toErrorResponse(error);
  }
}
