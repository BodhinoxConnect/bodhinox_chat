// /api/inbox/messages/[messageId]/hide (v2.4-j): hide a message from the team ("delete for me"). 404 { error: 'not_found' }
// while HIDE_MESSAGE_ENABLED is off, before any other work.
//   POST (agents and above, 60 a minute per member): 200 { status: 'hidden' | 'already' }; 404 unless the message is in a
//     chat the caller can see (a hidden message is invisible to agents, so 404 for them); 409 { reason: 'deleted' } when
//     the customer or the phone app already deleted it.
//   DELETE (admins and owners): show it to the team again. 200 { status: 'shown' | 'already' }; 404 as above.
// 400 for an id that is not a UUID. The customer always keeps the message: WhatsApp and Instagram do not let a business
// delete it for them, and nothing here calls Meta. Session and CSRF are enforced by the proxy.

import { NextResponse } from 'next/server';

import { NO_STORE, UUID } from '@/lib/ai/assist/http';
import { tenantOf } from '@/lib/audience/http';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { withTenant } from '@/lib/db/tenant';
import { hideMessagesEnabled } from '@/lib/inbox/hidden-message';
import { hideMessage, unhideMessage } from '@/lib/inbox/message-hide';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';

type Params = { params: Promise<{ messageId: string }> };

const answer = (status: number, body: Record<string, unknown>) => NextResponse.json(body, { status, headers: NO_STORE });
const notFound = () => answer(404, { error: 'not_found' });

export async function POST(_request: Request, { params }: Params) {
  if (!hideMessagesEnabled()) return notFound();
  try {
    const ctx = await requireRole('agent');
    const limit = await checkRateLimit(`messageHide:${ctx.userId}`, { limit: 60, windowMs: 60_000 });
    if (!limit.success) return rateLimitResponse(limit);
    const { messageId } = await params;
    if (!UUID.test(messageId)) return answer(400, { error: 'invalid_request' });
    const result = await withTenant(tenantOf(ctx), (tx) => hideMessage(tx, tenantOf(ctx), messageId));
    if (result === 'not_found') return notFound();
    if (result === 'deleted') return answer(409, { reason: 'deleted' });
    return answer(200, { status: result });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function DELETE(_request: Request, { params }: Params) {
  if (!hideMessagesEnabled()) return notFound();
  try {
    const ctx = await requireRole('admin');
    const { messageId } = await params;
    if (!UUID.test(messageId)) return answer(400, { error: 'invalid_request' });
    const result = await withTenant(tenantOf(ctx), (tx) => unhideMessage(tx, tenantOf(ctx), messageId));
    if (result === 'not_found') return notFound();
    return answer(200, { status: result });
  } catch (error) {
    return toErrorResponse(error);
  }
}
