// GET /api/payments/whatsapp-pay/eligibility?conversation_id=<uuid> — can this conversation get a
//     WhatsApp Pay ("Review and pay") request right now? (agent and above)
//     -> { pay_in_chat, reason, goods_type }. 404 conversation_not_found for an unknown, foreign or
//     invisible conversation; 404 { code: 'whatsapp_pay_disabled' } while WHATSAPP_PAY_ENABLED is off.

import { NextResponse } from 'next/server';

import { requireRole } from '@/lib/auth/account';
import { tenantOf } from '@/lib/audience/http';
import { withTenant } from '@/lib/db/tenant';
import { decidePayInChat, loadPayInChatFacts } from '@/lib/payments/whatsapp-pay/eligibility';
import { whatsappPayEnabled } from '@/lib/payments/whatsapp-pay/enabled';
import { payErrorResponse, WhatsAppPayError } from '@/lib/payments/whatsapp-pay/errors';

const headers = { 'Cache-Control': 'private, no-store' };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export async function GET(request: Request) {
  try {
    const ctx = await requireRole('agent');
    if (!whatsappPayEnabled()) return NextResponse.json({ code: 'whatsapp_pay_disabled' }, { status: 404, headers });
    const conversationId = new URL(request.url).searchParams.get('conversation_id') ?? '';
    if (!UUID.test(conversationId)) throw new WhatsAppPayError('conversation_not_found');
    const loaded = await withTenant(tenantOf(ctx), (tx) => loadPayInChatFacts(tx, ctx.accountId, conversationId));
    if (!loaded) throw new WhatsAppPayError('conversation_not_found');
    const decision = decidePayInChat({ ...loaded.facts, currency: 'INR' });
    return NextResponse.json({
      pay_in_chat: decision.mode === 'pay_in_chat',
      reason: decision.mode === 'link' ? decision.reason : null,
      goods_type: loaded.config?.goods_type ?? null,
    }, { headers });
  } catch (error) {
    return payErrorResponse(error);
  }
}
