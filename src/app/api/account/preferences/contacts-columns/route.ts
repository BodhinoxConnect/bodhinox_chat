// GET /api/account/preferences/contacts-columns — the signed-in member's own Contacts table columns.
//   200 { columns: string[] | null } (null: never chosen, the table shows its defaults), and `contact_tools: true`
//   only while CONTACT_TOOLS_ENABLED is on: the table then offers saved views and remembers its sort (A07, 176).
//   Likewise `contact_archive: true` (CONTACT_ARCHIVE_ENABLED, 152) and `contact_bulk_sequence: true` (CONTACT_BULK_SEQUENCE_ENABLED, 172).
// PUT /api/account/preferences/contacts-columns — { columns: string[] } known column ids
//   (src/lib/contacts/column-ids.ts), each at most once. 200 { columns } in table order; 400 invalid.
// Any member (viewer and up) reads and saves only their own choice: the member comes from the
// session, and RLS limits writes to their own row.

import { NextResponse } from 'next/server';

import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account';
import { tenantOf } from '@/lib/audience/http';
import { parseContactColumnChoice } from '@/lib/contacts/column-ids';
import { contactArchiveEnabled, contactBulkSequenceEnabled, contactToolsEnabled } from '@/lib/contacts/tools-flag';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { getContactColumns, saveContactColumns } from '@/lib/settings/member-preferences';

const PRIVATE = { 'Cache-Control': 'private, no-store' };

export async function GET() {
  try {
    const ctx = await getCurrentAccount();
    return NextResponse.json({
      columns: await getContactColumns(tenantOf(ctx)),
      ...(contactToolsEnabled() ? { contact_tools: true } : {}),
      ...(contactArchiveEnabled() ? { contact_archive: true } : {}),
      ...(contactBulkSequenceEnabled() ? { contact_bulk_sequence: true } : {}),
    }, { headers: PRIVATE });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function PUT(request: Request) {
  try {
    const ctx = await getCurrentAccount();
    const limit = await checkRateLimit(`preferences:contacts-columns:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    const body = (await request.json().catch(() => null)) as { columns?: unknown } | null;
    const keys = body && typeof body === 'object' && !Array.isArray(body) ? Object.keys(body) : null;
    const columns = keys?.length === 1 && keys[0] === 'columns' ? parseContactColumnChoice(body!.columns) : null;
    if (!columns) return NextResponse.json({ error: 'invalid_columns', code: 'invalid_columns' }, { status: 400 });
    return NextResponse.json({ columns: await saveContactColumns(tenantOf(ctx), columns) }, { headers: PRIVATE });
  } catch (error) {
    return toErrorResponse(error);
  }
}
