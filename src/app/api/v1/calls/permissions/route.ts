// GET /api/v1/calls/permissions: who may be called, latest change first (scope: calls:read). Filters: contact_id, status.
// 404 while WHATSAPP_CALLING_ENABLED is off; empty while WHATSAPP_CALLING_OUTBOUND_ENABLED is off.
import { listApiCallPermissions, parsePermissionQuery } from '@/lib/api/v1/calls';
import { fail, okList, toApiErrorResponse } from '@/lib/api/v1/respond';
import { withApiLog } from '@/lib/api/request-log';
import { requireApiKey } from '@/lib/auth/api-context';
import { callingEnabled } from '@/lib/whatsapp/calling/flag';

export const GET = withApiLog('/api/v1/calls/permissions', async function GET(request: Request) {
  if (!callingEnabled()) return fail('not_found', 'Not found', 404);
  try {
    const ctx = await requireApiKey(request, 'calls:read');
    const { items, nextCursor } = await listApiCallPermissions(ctx.accountId, parsePermissionQuery(request));
    return okList(items, nextCursor);
  } catch (err) {
    return toApiErrorResponse(err);
  }
});
