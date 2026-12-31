// GET /api/analytics/shop-checkout-links?preset=&from=&to= — checkout links made in the period per source, and how many were opened,
//   ordered from and paid (admins and owners, with click tracking in the plan). Behind CLICK_DETAILS_ENABLED: off, it answers
//   { available: false } and reads nothing. Counts only; the rules are in src/lib/commerce/checkout-links.ts.

import { analyticsReport } from '@/lib/analytics/http';
import { clickDetailsEnabled } from '@/lib/broadcasts/click-places';
import { checkoutLinkReport } from '@/lib/commerce/checkout-links';

export async function GET(request: Request) {
  return analyticsReport(request, 'admin', async ({ tx, accountId, range }) => (clickDetailsEnabled()
    ? { available: true, rows: await checkoutLinkReport(tx, accountId, range) }
    : { available: false }), 'click_tracking');
}
