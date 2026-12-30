// GET /api/analytics/explore?preset=&from=&to=&number=&compare=1&cards=<JSON>
// The charts of a member's own dashboards (viewer and above): up to MAX_CARDS
// questions from the fixed catalogue (explore/catalogue.ts), each answered with
// rows, totals and, when asked, the period before. A question the member's role
// (in the area of the figures: Deals for deals) or plan does not cover answers with that status and no figures; the others
// are still answered. Counts, amounts, durations and workspace names only.

import { parseQueries, runExplore } from '@/lib/analytics/explore/engine';
import { analyticsReport, previousRange, rangeSummary } from '@/lib/analytics/http';
import { insightFilters } from '@/lib/analytics/insight-filters';

export async function GET(request: Request) {
  return analyticsReport(request, 'viewer', async ({ tx, accountId, role, customRole, range, params }) => {
    const queries = parseQueries(params.get('cards'));
    const filters = insightFilters(params);
    return {
      previousRange: rangeSummary(previousRange(range)),
      cards: await runExplore({ tx, accountId, role, customRole, range, filters }, queries, { compare: params.get('compare') === '1' }),
    };
  });
}
