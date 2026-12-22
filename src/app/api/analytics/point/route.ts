// GET /api/analytics/point?metric=&group=&key=&preset=&from=&to=&channel=&number=
// The chats behind one point of a chat chart (viewer and above): at most 50, newest
// first, and whether more exist. Agents and viewers get only the chats they may open,
// and a member who sees masked numbers gets names and phones masked (point.ts). A
// member's point needs advanced_reports, like the Team tab. Never message text.

import { analyticsReport } from '@/lib/analytics/http';
import { insightFilters } from '@/lib/analytics/insight-filters';
import { pointChats } from '@/lib/analytics/point';

export async function GET(request: Request) {
  const byMember = new URL(request.url).searchParams.get('group') === 'member';
  return analyticsReport(request, 'viewer', ({ tx, accountId, userId, role, range, params }) =>
    pointChats(tx, { accountId, userId, role }, range, {
      metric: params.get('metric') ?? '', group: params.get('group') ?? '', key: params.get('key') ?? '',
      filters: insightFilters(params),
    }), byMember ? 'advanced_reports' : undefined);
}
