// GET /api/v1/numbers: the workspace's WhatsApp numbers, newest first (scope: messages:send or messages:read).
// Never the access token, the verify token or Meta's ids.
import { listCatalog, NUMBER_COLUMNS, serializeNumber } from '@/lib/api/v1/catalog';
import { forbidden, toApiErrorResponse } from '@/lib/api/v1/respond';
import { hasScope } from '@/lib/api-keys/scopes';
import { withApiLog } from '@/lib/api/request-log';
import { requireApiKey } from '@/lib/auth/api-context';

export const GET = withApiLog('/api/v1/numbers', async function GET(request: Request) {
  try {
    const ctx = await requireApiKey(request);
    if (!hasScope(ctx.scopes, 'messages:send') && !hasScope(ctx.scopes, 'messages:read'))
      throw forbidden("This API key is missing the 'messages:send' or 'messages:read' scope");
    return await listCatalog(ctx, request, { table: 'whatsapp_config', columns: NUMBER_COLUMNS, serialize: serializeNumber });
  } catch (err) {
    return toApiErrorResponse(err);
  }
});
