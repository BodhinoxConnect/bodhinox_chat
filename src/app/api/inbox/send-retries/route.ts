// GET /api/inbox/send-retries?conversation_id= — every member, viewers included.
//   The final automatic-retry outcomes (Batch D) of rate-limited sends in a conversation the caller can
//   see: 200 { retries: [{ message_id, provider_message_id, attempts, outcome, reason_code }] }, newest
//   first, at most 200. Ids and reason codes only. Read-only.

import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { tenantOf } from '@/lib/audience/http';
import { listConversationSendRetries } from '@/lib/whatsapp/send-retry-log';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const NO_STORE = { 'Cache-Control': 'private, no-store' };

export async function GET(request: Request) {
  try {
    const ctx = await requireRole('viewer');
    const conversationId = new URL(request.url).searchParams.get('conversation_id') ?? '';
    if (!UUID.test(conversationId)) return NextResponse.json({ error: 'invalid_request' }, { status: 400, headers: NO_STORE });
    const retries = await listConversationSendRetries(tenantOf(ctx), conversationId);
    return NextResponse.json({ retries }, { headers: NO_STORE });
  } catch (error) {
    return toErrorResponse(error);
  }
}
