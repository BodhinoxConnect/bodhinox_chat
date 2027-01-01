// POST /api/v1/conversations/{id}/messages/prepare: what the same call without /prepare would send, and the confirmation that sends it
// (backlog 290; scope: messages:send). Same body. Sends nothing. 200 { preview, confirmation, expires_at }.
// Off (API_KEY_ACCESS_LEVELS_ENABLED) and a key without a level: 404.
import { withApiLog } from '@/lib/api/request-log';
import { issueConfirmation, requirePrepareOn } from '@/lib/api/v1/confirmations';
import { apiText } from '@/lib/api/v1/conversation-send';
import { fail, ok, toApiErrorResponse } from '@/lib/api/v1/respond';
import { requireApiKey } from '@/lib/auth/api-context';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const POST = withApiLog('/api/v1/conversations/:id/messages/prepare', async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const ctx = await requireApiKey(request, 'messages:send');
    requirePrepareOn(ctx);
    const { id } = await params;
    if (!UUID.test(id)) return fail('not_found', 'Conversation not found', 404);
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    const text = apiText(body?.text);
    if (!body || !text) return fail('bad_request', "'text' is required (1-4096 characters)", 400);
    const { data, error } = await ctx.db.from('conversations').select('channel').eq('id', id).eq('account_id', ctx.accountId).maybeSingle();
    if (error) throw new Error('Conversation lookup failed');
    if (!data) return fail('not_found', 'Conversation not found', 404);
    const channel = (data as { channel: string | null }).channel ?? 'whatsapp';
    return ok({
      preview: { conversation_id: id, channel, type: 'text', text },
      ...(await issueConfirmation(ctx, 'conversation_message', id.toLowerCase(), body, null)),
    });
  } catch (err) {
    return toApiErrorResponse(err);
  }
});
