// GET /api/analytics/shop-sales?preset=&from=&to= — sales by product, by day and by channel, net of refunds, per currency in minor
//   units (admins and owners; at most 366 days), plus the previous period by day. Amounts and counts only, no customer data.

import { analyticsReport, previousRange, rangeSummary } from '@/lib/analytics/http';
import { salesByDay, salesReport } from '@/lib/commerce/shop-reports';

export async function GET(request: Request) {
  return analyticsReport(request, 'admin', async ({ tx, accountId, range }) => {
    const previous = previousRange(range);
    return {
      sales: await salesReport(tx, accountId, range),
      previousRange: rangeSummary(previous),
      previousByDay: await salesByDay(tx, accountId, previous),
    };
  });
}
