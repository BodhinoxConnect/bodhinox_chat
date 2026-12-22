// GET  /api/payments/whatsapp-pay/requests — requests newest first, 50 a page (agent and above).
//      ?status=&before=<the last page's next_before>. 200 { requests, next_before }. Only requests of
//      conversations the member may see.
// POST /api/payments/whatsapp-pay/requests — send a WhatsApp Pay "Review and pay" bubble (agent and above).
//      { amount (major units) | amount_minor, currency ('INR' only), description?, message, conversation_id,
//        expire_minutes? (60..259200), items?: [{ name, amount_minor, quantity }], tax_minor?, shipping_minor?,
//        discount_minor?, client_request_id }
//      `client_request_id` (a UUID per click) is the idempotency key: the same id returns the request already
//      claimed and never sends a second bubble. 201 created / 200 existing with { request, outcome, send }.
//      404 { code: 'whatsapp_pay_disabled' } while WHATSAPP_PAY_ENABLED is off.

import { NextResponse } from 'next/server';

import { requireRole } from '@/lib/auth/account';
import { tenantOf } from '@/lib/audience/http';
import { MoneyError, parseAmountField } from '@/lib/commerce/money';
import { withTenant } from '@/lib/db/tenant';
import { whatsappPayEnabled } from '@/lib/payments/whatsapp-pay/enabled';
import { payErrorResponse, WhatsAppPayError } from '@/lib/payments/whatsapp-pay/errors';
import { BODY_MAX, ITEMS_MAX, normalizeOrder, type WaPayItem } from '@/lib/payments/whatsapp-pay/payload';
import { createWhatsAppPayRequest, listPayRequests, PAY_REQUEST_CURSOR, WA_PAY_REQUEST_STATUSES } from '@/lib/payments/whatsapp-pay/requests';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';

const headers = { 'Cache-Control': 'private, no-store' };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
/** Same keys and limits as payment links: one agent and one workspace share the budget. */
const CREATE_LIMIT = { limit: 20, windowMs: 60_000 };
const ACCOUNT_CREATE_LIMIT = { limit: 300, windowMs: 60 * 60_000 };
const MIN_EXPIRE_MINUTES = 60;
const MAX_EXPIRE_MINUTES = 60 * 24 * 180;
const DESCRIPTION_MAX = 2048;

const optionalMinor = (value: unknown): number | null | undefined => {
  if (value === undefined || value === null) return undefined;
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : null;
};

function parseItems(value: unknown): WaPayItem[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.length === 0 || value.length > ITEMS_MAX) throw new WhatsAppPayError('invalid_items');
  return value.map((raw) => {
    if (!raw || typeof raw !== 'object') throw new WhatsAppPayError('invalid_items');
    const item = raw as Record<string, unknown>;
    if (typeof item.name !== 'string' || typeof item.amount_minor !== 'number' || typeof item.quantity !== 'number') throw new WhatsAppPayError('invalid_items');
    return { name: item.name, amountMinor: item.amount_minor, quantity: item.quantity };
  });
}

export async function GET(request: Request) {
  try {
    const ctx = await requireRole('agent');
    if (!whatsappPayEnabled()) return NextResponse.json({ code: 'whatsapp_pay_disabled' }, { status: 404, headers });
    const params = new URL(request.url).searchParams;
    const statusRaw = params.get('status');
    const status = WA_PAY_REQUEST_STATUSES.find((s) => s === statusRaw);
    if (statusRaw && !status) throw new WhatsAppPayError('invalid_request');
    const before = params.get('before') || undefined;
    // The shape, then a real date (Postgres would refuse month 13).
    if (before && (!PAY_REQUEST_CURSOR.test(before) || Number.isNaN(Date.parse(before.split('|')[0])))) throw new WhatsAppPayError('invalid_request');
    const { requests, nextBefore } = await withTenant(tenantOf(ctx), (tx) => listPayRequests(tx, ctx.accountId, { status, before, limit: 50 }));
    return NextResponse.json({ requests, next_before: nextBefore }, { headers });
  } catch (error) {
    return payErrorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    const ctx = await requireRole('agent');
    if (!whatsappPayEnabled()) return NextResponse.json({ code: 'whatsapp_pay_disabled' }, { status: 404, headers });
    const userLimit = await checkRateLimit(`paymentLink:${ctx.userId}`, CREATE_LIMIT);
    if (!userLimit.success) return rateLimitResponse(userLimit);

    let input: Record<string, unknown>;
    try {
      const parsed: unknown = await request.json();
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('shape');
      input = parsed as Record<string, unknown>;
    } catch {
      throw new WhatsAppPayError('invalid_request');
    }
    const clientRequestId = typeof input.client_request_id === 'string' && UUID.test(input.client_request_id) ? input.client_request_id : null;
    if (!clientRequestId) return NextResponse.json({ error: new WhatsAppPayError('invalid_request').message, code: 'client_request_id' }, { status: 400, headers });
    const conversationId = typeof input.conversation_id === 'string' && UUID.test(input.conversation_id) ? input.conversation_id : null;
    if (!conversationId) throw new WhatsAppPayError('conversation_not_found');
    const currency = typeof input.currency === 'string' ? input.currency.trim().toUpperCase() : 'INR';
    if (currency !== 'INR') throw new WhatsAppPayError('currency_not_supported');

    let amountMinor: number | undefined;
    try {
      if (input.amount_minor !== undefined && input.amount_minor !== null) {
        amountMinor = typeof input.amount_minor === 'number' ? input.amount_minor : NaN;
      } else if (typeof input.amount === 'string' || typeof input.amount === 'number') {
        amountMinor = parseAmountField(input.amount, 'INR');
      }
    } catch (error) {
      if (error instanceof MoneyError) throw new WhatsAppPayError('invalid_amount');
      throw error;
    }
    const items = parseItems(input.items);
    if (amountMinor === undefined && !items) throw new WhatsAppPayError('invalid_amount');
    const taxMinor = optionalMinor(input.tax_minor);
    const shippingMinor = optionalMinor(input.shipping_minor);
    const discountMinor = optionalMinor(input.discount_minor);
    if (taxMinor === null || shippingMinor === null || discountMinor === null) throw new WhatsAppPayError('invalid_amount');
    const description = input.description === undefined || input.description === null || input.description === '' ? null : input.description;
    if (description !== null && (typeof description !== 'string' || description.length > DESCRIPTION_MAX)) throw new WhatsAppPayError('invalid_request');
    const message = typeof input.message === 'string' ? input.message.trim() : '';
    if (!message || message.length > BODY_MAX) throw new WhatsAppPayError('invalid_message');
    let expireBy: Date | null = null;
    if (input.expire_minutes !== undefined && input.expire_minutes !== null) {
      const minutes = input.expire_minutes;
      if (typeof minutes !== 'number' || !Number.isInteger(minutes) || minutes < MIN_EXPIRE_MINUTES || minutes > MAX_EXPIRE_MINUTES) {
        throw new WhatsAppPayError('invalid_expiry');
      }
      expireBy = new Date(Date.now() + minutes * 60_000);
    }

    // Bad totals are refused here, before the workspace limit is spent.
    const order = { amountMinor, items, taxMinor, shippingMinor, discountMinor, description: description as string | null };
    normalizeOrder({ ...order, defaultItemName: 'x' });

    const accountLimit = await checkRateLimit(`paymentLinkAccount:${ctx.accountId}`, ACCOUNT_CREATE_LIMIT);
    if (!accountLimit.success) return rateLimitResponse(accountLimit);

    const result = await createWhatsAppPayRequest({
      accountId: ctx.accountId, userId: ctx.userId, role: ctx.role, conversationId, clientRequestId,
      ...order, message, expireBy, manual: true,
    });
    return NextResponse.json(result, { status: result.outcome === 'existing' ? 200 : 201, headers });
  } catch (error) {
    return payErrorResponse(error);
  }
}
