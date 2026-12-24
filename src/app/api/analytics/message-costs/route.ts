// GET /api/analytics/message-costs?preset=&from=&to=
// What the workspace's WhatsApp messages cost at Meta in the range (src/lib/analytics/message-costs.ts):
// billable messages and approximate cost per category from Meta's daily pricing analytics, and free
// messages from delivered status webhooks. Spend is billing-class: owners and admins only (the table's
// RLS also hides it from other roles). Counts and money only; Meta bills the workspace directly.

import { analyticsReport } from '@/lib/analytics/http';
import { messageCostSummary } from '@/lib/analytics/message-costs';

export async function GET(request: Request) {
  return analyticsReport(request, 'admin', async ({ tx, accountId, range }) => ({
    costs: await messageCostSummary(tx, accountId, range),
  }));
}
