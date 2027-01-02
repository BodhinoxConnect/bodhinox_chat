// ============================================================
// POST /api/v1/messages — send a WhatsApp message via the public API.
//
// The headline public endpoint (issue #245). Unlike the dashboard's
// `/api/whatsapp/send` (which takes an internal `conversation_id`),
// this takes a phone number — what an external automation actually
// has — resolves-or-creates the contact + conversation, then runs the
// same shared send core.
//
// Auth: API key with the `messages:send` scope. Account context (and
// the service-role client) come from `requireApiKey`.
//
// Body:
//   {
//     "to": "+14155550123",                 // required, E.164
//     "type": "text",                        // text|template|interactive|image|video|document|audio (default: text)
//                                            // ('location' is an inbox composer type only; the public API refuses it)
//     "text": "Hello!",                      // text body, or media caption
//     "media_url": "https://…/file.pdf",     // required for image/video/document/audio
//     "media_id": "<uuid>",                  // instead of media_url (v3.2-e, API_V1_EXTRAS_ENABLED): the id from POST /api/v1/media
//                                            // or of a media library file; an unknown one is 404
//     "filename": "invoice.pdf",             // optional, document filename
//     "template": {                          // required when type=template
//       "name": "order_update",
//       "language": "en_US",
//       "params": ["A123"] | { "body": [...] }   // array = positional body; object = structured
//     },
//     "reply_to_message_id": "<uuid>",       // optional, must be in the same conversation
//     "name": "Jane Doe",                    // optional, names a newly-created contact
//     "phone_number_id": "1234567890",       // optional Meta phone number id to send from (default: the workspace's default number)
//     "confirmation": "confirm_..."          // from POST /api/v1/messages/prepare; required for a key with an access level (backlog 290)
//   }
//
// Response (201):
//   { "data": { "message_id", "whatsapp_message_id", "conversation_id",
//               "contact_id", "contact_created" } }
// ============================================================

import { withApiLog } from '@/lib/api/request-log';
import { assertSameState, sendConfirmed, takeConfirmation } from '@/lib/api/v1/confirmations';
import { previewMessage, readMessageRequest, type MessageRequest } from '@/lib/api/v1/message-request';
import { requireApiKey, type ApiKeyContext } from '@/lib/auth/api-context';
import { ok, fail, toApiErrorResponse } from '@/lib/api/v1/respond';
import { resolveConversationByPhone } from '@/lib/whatsapp/resolve-conversation';
import { sendMessageToConversation, SendMessageError } from '@/lib/whatsapp/send-message';

/** Finds or creates the conversation for this phone, then sends. Both steps share `SendMessageError`. */
async function send(ctx: ApiKeyContext, request: MessageRequest, whatsappConfigId: string | null, onDispatch?: () => void) {
  const resolved = await resolveConversationByPhone(ctx.db, ctx.accountId, request.to, request.name, { whatsappConfigId });
  const result = await sendMessageToConversation(ctx.db, ctx.accountId, { conversationId: resolved.conversationId, ...request.params, onDispatch });
  return {
    message_id: result.messageId,
    whatsapp_message_id: result.whatsappMessageId,
    conversation_id: resolved.conversationId,
    contact_id: resolved.contactId,
    contact_created: resolved.contactCreated,
  };
}

export const POST = withApiLog('/api/v1/messages', async function POST(request: Request) {
  try {
    const ctx = await requireApiKey(request, 'messages:send');

    const body = (await request.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
    if (!body || typeof body !== 'object') {
      return fail('bad_request', 'Request body must be a JSON object', 400);
    }

    const confirmation = await takeConfirmation(ctx, 'message', '', body);
    if (!confirmation) {
      const message = await readMessageRequest(ctx, body);
      return ok(await send(ctx, message, message.whatsappConfigId), 201);
    }
    // Backlog 290: every check runs inside the single use, so a repeat gets the first answer whatever changed since.
    return ok(await sendConfirmed(ctx.accountId, confirmation, async (asking) => {
      const message = await readMessageRequest(ctx, body);
      const { state, whatsappConfigId } = await previewMessage(ctx, message);
      assertSameState(confirmation, state);
      return send(ctx, message, whatsappConfigId, asking);
    }), 201);
  } catch (err) {
    if (err instanceof SendMessageError) {
      return fail(err.code, err.message, err.status);
    }
    return toApiErrorResponse(err);
  }
});
