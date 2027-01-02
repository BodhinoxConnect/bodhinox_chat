// POST /api/v1/broadcasts/prepare: who POST /api/v1/broadcasts would send to, who is left out and why, the estimated cost, and the
// confirmation that launches it (backlog 290; scope: broadcasts:send). Same body. Queues nothing and creates no contact.
// 200 { preview, confirmation, expires_at }. Off (API_KEY_ACCESS_LEVELS_ENABLED) and a key without a level: 404.
import { withApiLog } from '@/lib/api/request-log';
import { previewBroadcast, readBroadcastRequest } from '@/lib/api/v1/broadcast-request';
import { issueConfirmation, requirePrepareOn } from '@/lib/api/v1/confirmations';
import { fail, ok, toApiErrorResponse } from '@/lib/api/v1/respond';
import { requireApiKey } from '@/lib/auth/api-context';
import { BroadcastError } from '@/lib/whatsapp/broadcast-core';

export const POST = withApiLog('/api/v1/broadcasts/prepare', async function POST(request: Request) {
  try {
    const ctx = await requireApiKey(request, 'broadcasts:send');
    requirePrepareOn(ctx);
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== 'object') return fail('bad_request', 'Request body must be a JSON object', 400);
    const { preview, state } = await previewBroadcast(ctx, readBroadcastRequest(body));
    return ok({ preview, ...(await issueConfirmation(ctx, 'campaign', '', body, state)) });
  } catch (err) {
    if (err instanceof BroadcastError) return fail(err.code, err.message, err.status);
    return toApiErrorResponse(err);
  }
});
