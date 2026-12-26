// Shared by GET /api/analytics/webchat and its CSV export (v1.2-w8): 404 while WEBCHAT_ENABLED is off
// (before any session read), else the website chat report through analyticsReport (live session, viewer
// and above, rate limit, tenant transaction with a statement timeout, the web_chat plan feature or 402).
// ?preset=&from=&to= as the other reports, widget=<id> for one widget, summary=1 for the totals only (the
// Overview card). The channel and number parameters do not apply.
import { Prisma } from '@prisma/client';
import { NextResponse } from 'next/server';

import { analyticsReport, previousRange, rangeSummary } from '@/lib/analytics/http';
import { webchatEnabled } from '@/lib/webchat/config';
import { webchatAccessSql, webchatReport, webchatTotals } from '@/lib/webchat/report';

export async function webchatJson(request: Request, options: { summary?: boolean } = {}): Promise<NextResponse> {
  if (!webchatEnabled()) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  return analyticsReport<object>(request, 'viewer', async ({ tx, accountId, range, params }) => {
    const filters = { widgetId: params.get('widget') || null };
    if (options.summary !== false && params.get('summary') === '1') return { webchat: { totals: await webchatTotals(tx, accountId, range, filters) } };
    const previous = previousRange(range);
    const webchat = await webchatReport(tx, accountId, range, previous, filters);
    const widgets = await tx.$queryRaw<{ id: string; name: string; deleted: boolean }[]>(Prisma.sql`
      SELECT id::text AS id, name, deleted_at IS NOT NULL AS deleted FROM web_widgets
      WHERE account_id=${accountId}::uuid AND ${webchatAccessSql(accountId)} ORDER BY created_at, id LIMIT 50`);
    return { previousRange: rangeSummary(previous), webchat, widgets };
  }, 'web_chat');
}
