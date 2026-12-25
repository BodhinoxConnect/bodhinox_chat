// GET /api/v1/calls/{id}: one WhatsApp call, the same item as the list (scope: calls:read). 404 for another workspace's
// id, and while WHATSAPP_CALLING_ENABLED is off.
import { getApiCall } from '@/lib/api/v1/calls';
import { fail, ok, toApiErrorResponse } from '@/lib/api/v1/respond';
import { withApiLog } from '@/lib/api/request-log';
import { requireApiKey } from '@/lib/auth/api-context';
import { callingEnabled } from '@/lib/whatsapp/calling/flag';

export const GET = withApiLog('/api/v1/calls/:id', async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!callingEnabled()) return fail('not_found', 'Not found', 404);
  try {
    const ctx = await requireApiKey(request, 'calls:read');
    const call = await getApiCall(ctx.accountId, (await params).id);
    return call ? ok(call) : fail('not_found', 'Call not found', 404);
  } catch (err) {
    return toApiErrorResponse(err);
  }
});
