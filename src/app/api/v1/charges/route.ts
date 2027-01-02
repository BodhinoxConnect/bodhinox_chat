// GET /api/v1/charges?preset=|from=&to=: what WhatsApp messages cost at Meta, approximately (backlog 280; scope: charges:read).
// Off (API_V1_REPORTS_ENABLED, or the report's own WHATSAPP_SPEND_REPORT_ENABLED): 404.
import { withApiLog } from '@/lib/api/request-log';
import { reportFailure, whatsappCharges } from '@/lib/api/v1/account-reports';
import { apiV1ReportsEnabled } from '@/lib/api/v1/reports-flag';
import { fail, ok } from '@/lib/api/v1/respond';
import { requireApiKey } from '@/lib/auth/api-context';

export const GET = withApiLog('/api/v1/charges', async function GET(request: Request) {
  if (!apiV1ReportsEnabled()) return fail('not_found', 'Not found', 404);
  try {
    const charges = await whatsappCharges(await requireApiKey(request, 'charges:read'), new URL(request.url).searchParams);
    return charges ? ok(charges) : fail('not_found', 'Not found', 404);
  } catch (err) {
    return reportFailure(err);
  }
});
