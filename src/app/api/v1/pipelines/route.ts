// GET /api/v1/pipelines: the sales pipelines, newest first (backlog 280; scope: deals:read). Off (API_V1_REPORTS_ENABLED): 404.
import { withApiLog } from '@/lib/api/request-log';
import { assertDealsReadable, reportFailure } from '@/lib/api/v1/account-reports';
import { listCatalog, PIPELINE_COLUMNS, serializePipeline } from '@/lib/api/v1/catalog';
import { apiV1ReportsEnabled } from '@/lib/api/v1/reports-flag';
import { fail } from '@/lib/api/v1/respond';
import { requireApiKey } from '@/lib/auth/api-context';

export const GET = withApiLog('/api/v1/pipelines', async function GET(request: Request) {
  if (!apiV1ReportsEnabled()) return fail('not_found', 'Not found', 404);
  try {
    const ctx = await requireApiKey(request, 'deals:read');
    await assertDealsReadable(ctx);
    return await listCatalog(ctx, request, { table: 'pipelines', columns: PIPELINE_COLUMNS, serialize: serializePipeline });
  } catch (err) {
    return reportFailure(err);
  }
});
