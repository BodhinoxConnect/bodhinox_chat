// GET /api/v1/pipelines/{id}: open, won and lost deals of one pipeline in numbers, per stage and currency (backlog 280; scope: deals:read).
// No deal and no contact is listed. Off (API_V1_REPORTS_ENABLED): 404.
import { withApiLog } from '@/lib/api/request-log';
import { pipelineNumbers, reportFailure } from '@/lib/api/v1/account-reports';
import { apiV1ReportsEnabled } from '@/lib/api/v1/reports-flag';
import { fail, ok } from '@/lib/api/v1/respond';
import { requireApiKey } from '@/lib/auth/api-context';

export const GET = withApiLog('/api/v1/pipelines/:id', async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!apiV1ReportsEnabled()) return fail('not_found', 'Not found', 404);
  try {
    const ctx = await requireApiKey(request, 'deals:read');
    return ok(await pipelineNumbers(ctx, (await params).id));
  } catch (err) {
    return reportFailure(err);
  }
});
