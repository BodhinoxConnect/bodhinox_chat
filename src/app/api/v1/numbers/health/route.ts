// GET /api/v1/numbers/health: state, quality and sending limit of every WhatsApp number, as last checked (backlog 280; scope: health:read).
// Never a token or Meta's ids. Off (API_V1_REPORTS_ENABLED): 404.
import { withApiLog } from '@/lib/api/request-log';
import { numbersHealth, reportFailure } from '@/lib/api/v1/account-reports';
import { apiV1ReportsEnabled } from '@/lib/api/v1/reports-flag';
import { fail, ok } from '@/lib/api/v1/respond';
import { requireApiKey } from '@/lib/auth/api-context';

export const GET = withApiLog('/api/v1/numbers/health', async function GET(request: Request) {
  if (!apiV1ReportsEnabled()) return fail('not_found', 'Not found', 404);
  try {
    return ok(await numbersHealth(await requireApiKey(request, 'health:read')));
  } catch (err) {
    return reportFailure(err);
  }
});
