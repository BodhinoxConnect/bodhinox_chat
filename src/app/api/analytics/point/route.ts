// GET /api/analytics/point?metric=&group=&key=&preset=&from=&to=&channel=&number=&where=<JSON>
// The chats behind one point of a chat chart (viewer and above): at most 50, newest
// first, and whether more exist. Agents and viewers get only the chats they may open,
// and a member who sees masked numbers gets names and phones masked (point.ts). A
// member's point needs advanced_reports, like the Team tab. Never message text.

import { analyticsReport } from '@/lib/analytics/http';
import { insightFilters } from '@/lib/analytics/insight-filters';
import { pointChats } from '@/lib/analytics/point';
import { AnalyticsInputError } from '@/lib/analytics/queries';

/** The chart's filters; pointChats checks them. */
function readWhere(raw: string | null): unknown {
  if (!raw) return [];
  if (raw.length > 4096) throw new AnalyticsInputError('Invalid filters');
  try {
    return JSON.parse(raw);
  } catch {
    throw new AnalyticsInputError('Invalid filters');
  }
}

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  // Figures per member are part of the Team report, as a grouping and as a filter.
  const byMember = searchParams.get('group') === 'member' || !!searchParams.get('where')?.includes('member');
  return analyticsReport(request, 'viewer', ({ tx, accountId, userId, role, range, params }) =>
    pointChats(tx, { accountId, userId, role }, range, {
      metric: params.get('metric') ?? '', group: params.get('group') ?? '', key: params.get('key') ?? '',
      filters: insightFilters(params), where: readWhere(params.get('where')),
    }), byMember ? 'advanced_reports' : undefined);
}
