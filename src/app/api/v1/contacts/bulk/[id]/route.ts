// ============================================================
// GET /api/v1/contacts/bulk/{id} — how a bulk contact update stands (v3.2-e; scope: contacts:write).
//
// Response: { "data": { "job_id", "status": queued | running | done | failed, "total", "processed", "updated",
// "unchanged", "errors": [{ "index", "code" }], "created_at", "finished_at" } }. `index` is the row's place in the call,
// from 0. A job is kept for 7 days; another workspace's job answers 404. Off (API_V1_EXTRAS_ENABLED): 404.
// ============================================================

import { withApiLog } from '@/lib/api/request-log';
import { readBulkJob } from '@/lib/api/v1/bulk-contacts';
import { apiV1ExtrasEnabled } from '@/lib/api/v1/extras-flag';
import { fail, ok, toApiErrorResponse } from '@/lib/api/v1/respond';
import { requireApiKey } from '@/lib/auth/api-context';

export const GET = withApiLog('/api/v1/contacts/bulk/:id', async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!apiV1ExtrasEnabled()) return fail('not_found', 'Not found', 404);
  try {
    const ctx = await requireApiKey(request, 'contacts:write');
    const job = await readBulkJob(ctx.accountId, (await params).id);
    return job ? ok(job) : fail('not_found', 'Bulk update not found', 404);
  } catch (err) {
    return toApiErrorResponse(err);
  }
});
