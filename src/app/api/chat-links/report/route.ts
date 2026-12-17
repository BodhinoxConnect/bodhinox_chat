// GET /api/chat-links/report (v1.3-k, admins only): clicks and chats per person and team the links belong to.
import { NextResponse } from 'next/server';

import { tenantOf } from '@/lib/audience/http';
import { requireRole } from '@/lib/auth/account';
import { chatSourceTrackingEnabled } from '@/lib/chat-links/config';
import { linkError, linkNotFound, noStore } from '@/lib/chat-links/http';
import { assigneeReport } from '@/lib/chat-links/store';
import { withTenant } from '@/lib/db/tenant';

export async function GET() {
  if (!chatSourceTrackingEnabled()) return linkNotFound();
  try {
    const ctx = await requireRole('admin');
    return NextResponse.json({ rows: await withTenant(tenantOf(ctx), (tx) => assigneeReport(tx, ctx.accountId)) }, { headers: noStore });
  } catch (err) {
    return linkError(err);
  }
}
