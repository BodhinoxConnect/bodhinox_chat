// GET /api/analytics/attention?channel=&number=
// The Overview's "Needs attention" counts (viewer and above): open chats with
// no owner, unread chats, WhatsApp reply windows closing or closed, messages
// that failed today, and automations switched off. Live state, not a range;
// counts and automation names only. With FAILURE_REPORT_ENABLED on it also
// says the "Failed messages" report exists (failureReport: true), and with
// WHATSAPP_CALLING_ENABLED on that the Calls page exists (callReport: true). With WEBCHAT_ENABLED on, the plan feature
// and a widget, webchatReport: true shows the website chat card (v1.2-w8).
// With MESSAGE_LOG_ENABLED on, messageLog: true shows the Message log link (v1.3-n).

import { failureReportEnabled } from '@/lib/analytics/failures-config';
import { analyticsReport } from '@/lib/analytics/http';
import { insightFilters } from '@/lib/analytics/insight-filters';
import { attentionCounts } from '@/lib/analytics/insights';
import { webchatEnabled } from '@/lib/webchat/config';
import { webchatReportAvailable } from '@/lib/webchat/report';
import { messageLogEnabled } from '@/lib/reports/message-log-config';
import { callingEnabled } from '@/lib/whatsapp/calling/flag';

export async function GET(request: Request) {
  return analyticsReport(request, 'viewer', async ({ tx, accountId, range, params }) => ({
    attention: await attentionCounts(tx, accountId, range.timezone, insightFilters(params)),
    ...(failureReportEnabled() ? { failureReport: true } : {}),
    ...(callingEnabled() ? { callReport: true } : {}),
    ...(messageLogEnabled() ? { messageLog: true } : {}),
    ...(webchatEnabled() && (await webchatReportAvailable(tx, accountId)) ? { webchatReport: true } : {}),
  }));
}
