// POST /api/v1/messages/prepare: what POST /api/v1/messages would send, and the confirmation that sends it (backlog 290; scope:
// messages:send). Same body. Sends nothing and creates no contact. 200 { preview, confirmation, expires_at }.
// Off (API_KEY_ACCESS_LEVELS_ENABLED) and a key without a level: 404.
import { withApiLog } from '@/lib/api/request-log';
import { issueConfirmation, requirePrepareOn } from '@/lib/api/v1/confirmations';
import { previewMessage, readMessageRequest } from '@/lib/api/v1/message-request';
import { fail, ok, toApiErrorResponse } from '@/lib/api/v1/respond';
import { requireApiKey } from '@/lib/auth/api-context';
import { SendMessageError } from '@/lib/whatsapp/send-message';

export const POST = withApiLog('/api/v1/messages/prepare', async function POST(request: Request) {
  try {
    const ctx = await requireApiKey(request, 'messages:send');
    requirePrepareOn(ctx);
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== 'object') return fail('bad_request', 'Request body must be a JSON object', 400);
    const { preview, state } = await previewMessage(ctx, await readMessageRequest(ctx, body));
    return ok({ preview, ...(await issueConfirmation(ctx, 'message', '', body, state)) });
  } catch (err) {
    if (err instanceof SendMessageError) return fail(err.code, err.message, err.status);
    return toApiErrorResponse(err);
  }
});
