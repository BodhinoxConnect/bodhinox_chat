// GET /api/analytics/shop-automations/export?preset=&from=&to= — the shop automations report as a CSV download (admins and owners).
//   404 while SHOP_AUTOMATION_RESULTS_ENABLED is off. Each download is audited in the report's own transaction: no audit row, no file.

import { NextResponse } from 'next/server';
import { ForbiddenError, toErrorResponse } from '@/lib/auth/account';
import { hasMinRole } from '@/lib/auth/roles';
import { requireSession } from '@/lib/auth/session';
import { ANALYTICS_RATE_LIMIT } from '@/lib/analytics/http';
import { runAnalytics } from '@/lib/analytics/queries';
import { AnalyticsRangeError, parseRange, rangeInputFromSearchParams } from '@/lib/analytics/range';
import { automationResults, automationResultsCsv, shopAutomationResultsEnabled } from '@/lib/commerce/automation-results';
import { auditTx } from '@/lib/payments/ledger';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';

export async function GET(request: Request) {
  try {
    const session = await requireSession(request);
    if (!hasMinRole(session.role, 'admin')) throw new ForbiddenError('Insufficient workspace role');
    if (!shopAutomationResultsEnabled()) return NextResponse.json({ error: 'Not found' }, { status: 404 });
    const limit = await checkRateLimit(`analytics:${session.userId}`, ANALYTICS_RATE_LIMIT);
    if (!limit.success) return rateLimitResponse(limit);
    const params = new URL(request.url).searchParams;
    const { accountId, userId, role } = session;
    const { csv, startDay, endDay } = await runAnalytics({ accountId, userId, role }, async (tx, timezone) => {
      const range = parseRange(rangeInputFromSearchParams(params), timezone);
      const results = await automationResults(tx, accountId, range);
      await auditTx(tx, accountId, userId, 'commerce.automation_results_exported', accountId,
        { start_day: range.startDay, end_day: range.endDay, rows: results.rows.length });
      return { csv: automationResultsCsv(results), startDay: range.startDay, endDay: range.endDay };
    });
    return new NextResponse(csv, {
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="shop-automations-${startDay}-to-${endDay}.csv"`,
        'Cache-Control': 'private, no-store',
      },
    });
  } catch (error) {
    if (error instanceof AnalyticsRangeError) return NextResponse.json({ error: 'Invalid range' }, { status: 400 });
    return toErrorResponse(error);
  }
}
