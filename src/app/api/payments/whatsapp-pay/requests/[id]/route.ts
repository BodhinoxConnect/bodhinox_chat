// GET  /api/payments/whatsapp-pay/requests/{id} — one WhatsApp Pay request (agent and above).
// POST /api/payments/whatsapp-pay/requests/{id} — an action on it (agent and above):
//      { action: 'recheck' }  look the payment up at Meta and Razorpay now; settles it when
//                             both prove it paid. 200 { request, changed }.
//      { action: 'cancel' }   cancel a request still waiting for payment (order_status
//                             'canceled', sent once). A request found paid settles instead:
//                             200 { request, cancelled: false }.
//      404 { code: 'whatsapp_pay_disabled' } while WHATSAPP_PAY_ENABLED is off (before any lookup).
//      Mutation origin / CSRF is enforced for every staff mutation by src/proxy.ts.

import { NextResponse } from 'next/server';

import { requireRole } from '@/lib/auth/account';
import { tenantOf } from '@/lib/audience/http';
import { withTenant } from '@/lib/db/tenant';
import { whatsappPayEnabled } from '@/lib/payments/whatsapp-pay/enabled';
import { payErrorResponse, WhatsAppPayError } from '@/lib/payments/whatsapp-pay/errors';
import { cancelPayRequest, recheckPayRequest } from '@/lib/payments/whatsapp-pay/order-status';
import { getPayRequestView } from '@/lib/payments/whatsapp-pay/requests';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';

const headers = { 'Cache-Control': 'private, no-store' };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
/** Each action reaches Meta and Razorpay (same budget as payment link actions). */
const ACTION_LIMIT = { limit: 30, windowMs: 60_000 };

type Context = { params: Promise<{ id: string }> };

const disabled = () => NextResponse.json({ code: 'whatsapp_pay_disabled' }, { status: 404, headers });

export async function GET(_request: Request, context: Context) {
  try {
    const ctx = await requireRole('agent');
    if (!whatsappPayEnabled()) return disabled();
    const { id } = await context.params;
    const request = UUID.test(id) ? await withTenant(tenantOf(ctx), (tx) => getPayRequestView(tx, ctx.accountId, id)) : null;
    if (!request) throw new WhatsAppPayError('not_found');
    return NextResponse.json({ request }, { headers });
  } catch (error) {
    return payErrorResponse(error);
  }
}

export async function POST(request: Request, context: Context) {
  try {
    const ctx = await requireRole('agent');
    if (!whatsappPayEnabled()) return disabled();
    const { id } = await context.params;
    const limit = await checkRateLimit(`paymentLinkAction:${ctx.userId}`, ACTION_LIMIT);
    if (!limit.success) return rateLimitResponse(limit);
    let input: Record<string, unknown>;
    try {
      const parsed: unknown = await request.json();
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('shape');
      input = parsed as Record<string, unknown>;
    } catch {
      throw new WhatsAppPayError('invalid_request');
    }
    // The caller's own role must see the request (another workspace's id is 404, nothing written); actions then run as the worker.
    const view = UUID.test(id) ? await withTenant(tenantOf(ctx), (tx) => getPayRequestView(tx, ctx.accountId, id)) : null;
    if (!view) throw new WhatsAppPayError('not_found');

    switch (input.action) {
      case 'recheck':
        return NextResponse.json(await recheckPayRequest(ctx.accountId, view.id), { headers });
      case 'cancel':
        return NextResponse.json(await cancelPayRequest(ctx.accountId, ctx.userId, view.id), { headers });
      default:
        return NextResponse.json({ error: new WhatsAppPayError('invalid_request').message, code: 'action' }, { status: 400, headers });
    }
  } catch (error) {
    return payErrorResponse(error);
  }
}
