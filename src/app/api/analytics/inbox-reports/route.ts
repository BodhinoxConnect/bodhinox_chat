// GET /api/analytics/inbox-reports?preset=&from=&to=&channel=&number=
// The inbox reports of Analytics > Conversations (backlog 318, behind INBOX_REPORTS_ENABLED; 404 while it is off, before the
// session is read): messages outside opening hours, by kind, in the window or not, charged or free, and chats closed without an
// answer (src/lib/analytics/inbox-reports.ts). Viewer and above in Reports; the whole workspace, as the trends beside it. By number:
// only the numbers the member may use, the others as one line; 403 for a filter on another number. 400 range_too_long above 90 days.
// 503 busy when two heavy reports run already and none ends in time (heavy.ts).
import { NextResponse } from 'next/server';

import { analyticsReport } from '@/lib/analytics/http';
import { inboxReport } from '@/lib/analytics/inbox-reports';
import { inboxReportsEnabled } from '@/lib/analytics/inbox-reports-config';
import { insightFilters } from '@/lib/analytics/insight-filters';

export async function GET(request: Request) {
  if (!inboxReportsEnabled()) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  return analyticsReport(request, 'viewer', async ({ tx, accountId, range, params }) => ({
    inbox: await inboxReport(tx, accountId, range, insightFilters(params)),
  }), undefined, undefined, true);
}
