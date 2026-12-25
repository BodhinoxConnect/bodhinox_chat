// GET /api/analytics/message-log?preset=&from=&to=&channel=&number=&source=&status=&phone=&cursor=&limit=
// The message log (v1.3-n, behind MESSAGE_LOG_ENABLED; 404 while it is off, before the session is read):
// one page of the workspace's outgoing messages, newest first, over at most 90 days
// (src/lib/reports/message-log.ts). Viewer and above, every plan; agents and viewers get only the chats
// they may open. A member who sees masked numbers gets them masked here and may not search by number
// (403), since a match would confirm it. Never returned: message text, Meta's ids or Meta's error text.
import { NextResponse } from 'next/server';

import { analyticsReport } from '@/lib/analytics/http';
import { insightFilters } from '@/lib/analytics/insight-filters';
import { AnalyticsRangeError } from '@/lib/analytics/range';
import { ForbiddenError } from '@/lib/auth/account';
import { hasMinRole } from '@/lib/auth/roles';
import { loadPhoneMask, PHONE_MASKED_MESSAGE } from '@/lib/inbox/masking-apply';
import { MESSAGE_LOG_MAX_DAYS, messageLogEnabled } from '@/lib/reports/message-log-config';
import { listMessageLog, parseMessageLogQuery, resolvePhoneContactIds } from '@/lib/reports/message-log';

export async function GET(request: Request) {
  if (!messageLogEnabled()) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  return analyticsReport(request, 'viewer', async ({ tx, accountId, userId, role, range, params }) => {
    if (range.days > MESSAGE_LOG_MAX_DAYS) throw new AnalyticsRangeError('Range too long for the message log', 'range_too_long');
    const { phone, ...query } = parseMessageLogQuery(params);
    const filters = insightFilters(params);
    const masked = await loadPhoneMask(tx, { accountId, userId, role });
    if (phone && masked) throw new ForbiddenError(PHONE_MASKED_MESSAGE);
    const page = await listMessageLog(tx, { accountId, masked }, {
      ...query, from: range.from, to: range.to,
      channel: filters.channel ?? null, whatsappConfigId: filters.whatsappConfigId ?? null,
      contactIds: phone ? await resolvePhoneContactIds(tx, accountId, phone) : null,
    });
    return { ...page, masked, maxDays: MESSAGE_LOG_MAX_DAYS, canExport: hasMinRole(role, 'admin') };
  });
}
