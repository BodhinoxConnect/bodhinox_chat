// GET /api/v1/calls: WhatsApp calls, newest first (scope: calls:read). 404 while WHATSAPP_CALLING_ENABLED is off.
// Filters: direction, status, contact_id, conversation_id, from, to (on started_at). Ids and times only: never a phone
// number or a recording. There is no endpoint that starts, answers or ends a call.
import { listApiCalls, parseCallQuery } from '@/lib/api/v1/calls';
import { fail, okList, toApiErrorResponse } from '@/lib/api/v1/respond';
import { withApiLog } from '@/lib/api/request-log';
import { requireApiKey } from '@/lib/auth/api-context';
import { callingEnabled } from '@/lib/whatsapp/calling/flag';

export const GET = withApiLog('/api/v1/calls', async function GET(request: Request) {
  if (!callingEnabled()) return fail('not_found', 'Not found', 404);
  try {
    const ctx = await requireApiKey(request, 'calls:read');
    const { items, nextCursor } = await listApiCalls(ctx.accountId, parseCallQuery(request));
    return okList(items, nextCursor);
  } catch (err) {
    return toApiErrorResponse(err);
  }
});
