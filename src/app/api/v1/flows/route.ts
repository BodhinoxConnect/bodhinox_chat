// GET /api/v1/flows: the workspace's flows, newest first (scope: flows:read). Optional ?status=draft|active|paused.
// Names and status only, never a flow's steps. Archived flows are left out: `archived_at` marks one the plan switched
// off, status 'archived' one a person archived.
import { Prisma } from '@prisma/client';
import { FLOW_COLUMNS, FLOW_STATUSES, listCatalog, serializeFlow } from '@/lib/api/v1/catalog';
import { fail, toApiErrorResponse } from '@/lib/api/v1/respond';
import { withApiLog } from '@/lib/api/request-log';
import { requireApiKey } from '@/lib/auth/api-context';

export const GET = withApiLog('/api/v1/flows', async function GET(request: Request) {
  try {
    const ctx = await requireApiKey(request, 'flows:read');
    const status = new URL(request.url).searchParams.get('status');
    if (status !== null && !FLOW_STATUSES.includes(status))
      return fail('bad_request', `'status' must be one of: ${FLOW_STATUSES.join(', ')}`, 400);
    return await listCatalog(ctx, request, {
      table: 'flows', columns: FLOW_COLUMNS, serialize: serializeFlow,
      // left-e, v2.3-g: website chat and Messenger flows start only inside their chat, so the list leaves them out.
      filter: Prisma.sql`archived_at IS NULL AND channel_scope NOT IN ('webchat','messenger') AND ${status ? Prisma.sql`status=${status}` : Prisma.sql`status<>'archived'`}`,
    });
  } catch (err) {
    return toApiErrorResponse(err);
  }
});
