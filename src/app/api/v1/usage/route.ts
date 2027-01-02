// GET /api/v1/usage: the plan, its limits and use, and the month's AI credits (backlog 280; scope: usage:read).
// Off (API_V1_REPORTS_ENABLED): 404.
import { withApiLog } from '@/lib/api/request-log';
import { planUsage, reportFailure } from '@/lib/api/v1/account-reports';
import { apiV1ReportsEnabled } from '@/lib/api/v1/reports-flag';
import { fail, ok } from '@/lib/api/v1/respond';
import { requireApiKey } from '@/lib/auth/api-context';

export const GET = withApiLog('/api/v1/usage', async function GET(request: Request) {
  if (!apiV1ReportsEnabled()) return fail('not_found', 'Not found', 404);
  try {
    return ok(await planUsage(await requireApiKey(request, 'usage:read')));
  } catch (err) {
    return reportFailure(err);
  }
});
