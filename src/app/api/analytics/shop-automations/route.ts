// GET /api/analytics/shop-automations?preset=&from=&to= — what each shop automation sent, the orders that followed and the estimated
//   message cost (admins and owners). Behind SHOP_AUTOMATION_RESULTS_ENABLED: off, it answers { available: false } and reads nothing.
//   The counting rules are in src/lib/commerce/automation-results.ts; the CSV is /api/analytics/shop-automations/export.

import { analyticsReport } from '@/lib/analytics/http';
import { automationResults, shopAutomationResultsEnabled } from '@/lib/commerce/automation-results';

export async function GET(request: Request) {
  return analyticsReport(request, 'admin', async ({ tx, accountId, range }) => (shopAutomationResultsEnabled()
    ? { available: true, results: await automationResults(tx, accountId, range) }
    : { available: false }));
}
