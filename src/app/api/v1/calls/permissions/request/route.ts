// POST /api/v1/calls/permissions/request: ask a contact for permission to call (scope: calls:write). 404 unless both
// WHATSAPP_CALLING_ENABLED and WHATSAPP_CALLING_OUTBOUND_ENABLED are on.
// Body: { "conversation_id": "...", "body"?: "..." }. The Idempotency-Key header is required: a repeated request answers
// with the first outcome and the customer is asked once. 201 { event_id, message_id, conversation_id, via }.
import { z } from 'zod';
import { BodyTooLargeError, readBoundedBody } from '@/lib/api/bounded-body';
import { requestCallPermissionViaApi } from '@/lib/api/v1/call-permissions';
import { fail, ok, rateLimited, toApiErrorResponse } from '@/lib/api/v1/respond';
import { idempotencyKeyOf } from '@/lib/api/v1/start-flow';
import { withApiLog } from '@/lib/api/request-log';
import { requireApiKey } from '@/lib/auth/api-context';
import { CALL_PERMISSION_REQUEST_LIMIT } from '@/lib/calls/limits';
import { manualReplyBlock } from '@/lib/platform/lifecycle';
import { checkRateLimit } from '@/lib/rate-limit';
import { callingOutboundEnabled } from '@/lib/whatsapp/calling/flag';
import { REQUEST_BODY_MAX } from '@/lib/whatsapp/calling/permissions';

const BODY_LIMIT = 16 * 1024;
const schema = z.object({ conversation_id: z.uuid(), body: z.string().trim().min(1).max(REQUEST_BODY_MAX).optional() }).strict();

export const POST = withApiLog('/api/v1/calls/permissions/request', async function POST(request: Request) {
  if (!callingOutboundEnabled()) return fail('not_found', 'Not found', 404);
  try {
    const ctx = await requireApiKey(request, 'calls:write');
    const limit = await checkRateLimit(`apikey-callperm:${ctx.keyId}`, CALL_PERMISSION_REQUEST_LIMIT);
    if (!limit.success) throw rateLimited(limit);

    const idempotencyKey = idempotencyKeyOf(request);
    if (idempotencyKey === null) return fail('idempotency_key_required', 'Send an Idempotency-Key header', 400);
    if (idempotencyKey === 'invalid') return fail('bad_request', 'Idempotency-Key must be 1-200 printable characters', 400);

    let body: unknown = null;
    try {
      body = JSON.parse(new TextDecoder().decode(await readBoundedBody(request, BODY_LIMIT)));
    } catch (error) {
      if (error instanceof BodyTooLargeError) return fail('bad_request', 'The request body is too large', 413);
    }
    const parsed = schema.safeParse(body);
    if (!parsed.success)
      return fail('bad_request', `Send { conversation_id, body? } only: an id, and a text of 1-${REQUEST_BODY_MAX} characters`, 400);

    // As POST /conversations/{id}/messages: refused before anything is recorded.
    const block = await manualReplyBlock({ accountId: ctx.accountId, role: 'owner' });
    if (block === 'demo') return fail('demo_workspace', 'This is a demo workspace, so nothing is sent', 403);
    if (block) return fail('workspace_manual_blocked', 'Sending from this workspace is paused by Bodhinox support', 403);

    const outcome = await requestCallPermissionViaApi({
      accountId: ctx.accountId, keyId: ctx.keyId, conversationId: parsed.data.conversation_id, body: parsed.data.body, idempotencyKey,
    });
    return outcome.ok ? ok(outcome.sent, 201) : fail(outcome.code, outcome.message, outcome.status);
  } catch (err) {
    return toApiErrorResponse(err);
  }
});
