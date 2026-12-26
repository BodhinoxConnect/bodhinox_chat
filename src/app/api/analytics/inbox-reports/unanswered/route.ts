// GET /api/analytics/inbox-reports/unanswered?preset=&from=&to=&channel=&number=
// The chats closed without an answer (backlog 318, behind INBOX_REPORTS_ENABLED; 404 while it is off): the newest 500 this member
// may open in the inbox, and how many there are. Viewer and above in Reports and in Chats. Assigning and labelling them goes
// through POST /api/inbox/conversations/bulk, which checks everything again. 400 range_too_long above 90 days, 503 busy as beside it.
// Customer names and numbers, masked as in the inbox; no message text.
import { NextResponse } from 'next/server';

import { analyticsReport } from '@/lib/analytics/http';
import { unansweredChats } from '@/lib/analytics/inbox-reports';
import { inboxReportsEnabled } from '@/lib/analytics/inbox-reports-config';
import { insightFilters } from '@/lib/analytics/insight-filters';

export async function GET(request: Request) {
  if (!inboxReportsEnabled()) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  return analyticsReport(request, 'viewer', async ({ tx, accountId, userId, role, range, params }) =>
    unansweredChats(tx, { accountId, userId, role }, range, insightFilters(params)), undefined, 'chats', true);
}
