// ca3-a: the parts of a top-up that need no database, and the webhook when nothing can be stored.
import { createHmac } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const SECRET = 'test-only-topup';
const h = vi.hoisted(() => ({ transactions: 0 }));
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({ $transaction: async () => { h.transactions++; throw new Error('database down'); } }), getPrisma: () => ({}) }));
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: () => ({ success: true }), rateLimitResponse: () => Response.json({}, { status: 429 }) }));

import { POST as webhook } from '@/app/api/billing/webhook/route';
import { computeGst } from './gst';
import { splitInclusiveTotal } from './invoices';
import { HANDLED_EVENTS } from './subscriptions';
import { parseTopupEvent, runVoiceTopupJob, TOPUP_RUPEES, topupCredit } from './voice-topups';

const TOPUP = '11111111-1111-4111-8111-111111111111', ACCOUNT = '22222222-2222-4222-8222-222222222222';
const payment = { id: 'pay_One1', order_id: 'order_One1', amount: 11_800, amount_refunded: 0, currency: 'INR', status: 'captured', email: 'buyer@example.invalid',
  contact: '+910000000000', card: { last4: '4242' }, notes: { kind: 'bodhinox_voice_topup', topup_id: TOPUP, account_id: ACCOUNT, other: 'free text' } };
const body = (event: string, entity: unknown = payment, extra: Record<string, unknown> = {}) => ({ event, payload: { payment: { entity }, ...extra } });

describe('parseTopupEvent', () => {
  it('keeps ids and amounts only, of the three events of a one-time payment', () => {
    expect(parseTopupEvent(body('payment.captured'))).toEqual({ type: 'payment.captured', paymentId: 'pay_One1', orderId: 'order_One1', amountMinor: 11_800, refundedMinor: 0,
      currency: 'INR', refundId: null, disputeId: null, disputedMinor: null, hint: { topupId: TOPUP, accountId: ACCOUNT } });
    expect(parseTopupEvent(body('refund.processed', payment, { refund: { entity: { id: 'rfnd_One1', amount: 5 } } }))).toMatchObject({ refundId: 'rfnd_One1' });
    expect(parseTopupEvent(body('payment.dispute.created', payment, { dispute: { entity: { id: 'disp_One1', amount: 11_800 } } }))).toMatchObject({ disputeId: 'disp_One1', disputedMinor: 11_800 });
    expect(JSON.stringify(parseTopupEvent(body('payment.captured')))).not.toMatch(/buyer|4242|\+91|free text/);
  });

  it('reads no event the subscriptions act on, and nothing unusable', () => {
    for (const type of [...HANDLED_EVENTS, 'payment.authorized', 'order.paid']) expect(parseTopupEvent(body(type))).toBeNull();
    for (const bad of [null, 'x', [], {}, { event: 'payment.captured' }, body('payment.captured', { ...payment, id: 'x' }), body('payment.captured', null)])
      expect(parseTopupEvent(bad)).toBeNull();
  });

  it('drops what does not look like an id, an amount or a currency', () => {
    expect(parseTopupEvent(body('payment.captured', { id: 'pay_One1', order_id: "order_'; --", amount: 1.5, currency: 'rupees', notes: [] })))
      .toMatchObject({ orderId: null, amountMinor: null, refundedMinor: null, currency: null, hint: null });
    expect(parseTopupEvent(body('payment.captured', { ...payment, notes: { kind: 'bodhinox_voice_topup', topup_id: 'Asha' } }))?.hint).toEqual({ topupId: null, accountId: null });
  });
});

it('takes whole rupees within the limits only', () => {
  expect([topupCredit(TOPUP_RUPEES.min), topupCredit(TOPUP_RUPEES.max)]).toEqual([TOPUP_RUPEES.min * 100, TOPUP_RUPEES.max * 100]);
  for (const bad of [TOPUP_RUPEES.min - 1, TOPUP_RUPEES.max + 1, 500.5, -500, 0, NaN, Infinity, '500', null, undefined, [500]])
    expect(() => topupCredit(bad)).toThrow(expect.objectContaining({ code: 'invalid_amount', status: 400 }));
});

it('the taxable value on the invoice is exactly the credit, for every whole rupee, within a state and between states', () => {
  let wrong = 0;
  for (const stateCode of ['29', '36'])
    for (let rupees = TOPUP_RUPEES.min; rupees <= TOPUP_RUPEES.max; rupees++) {
      const credit = topupCredit(rupees), buyer = { stateCode, country: 'IN' };
      const charge = credit + computeGst({ amountMinor: credit, sellerStateCode: '29', buyerStateCode: stateCode, buyerCountry: 'IN' }).tax;
      if (charge * 100 !== credit * 118 || splitInclusiveTotal(charge, '29', buyer).subtotal !== credit) wrong++;
    }
  expect(wrong).toBe(0);
});

it('refuses a job without a usable id', async () => {
  for (const payload of [{}, { eventId: 'x' }, { topupId: 7 }]) await expect(runVoiceTopupJob(ACCOUNT, payload)).rejects.toThrow('Invalid top-up job');
});

describe('the webhook', () => {
  beforeEach(() => {
    h.transactions = 0;
    for (const [key, value] of Object.entries({ BILLING_RAZORPAY_KEY_ID: 'rzp_test_topup', BILLING_RAZORPAY_KEY_SECRET: 'test-only', BILLING_RAZORPAY_WEBHOOK_SECRET: SECRET })) vi.stubEnv(key, value);
  });
  const send = (value: unknown, secret = SECRET) => {
    const raw = JSON.stringify(value);
    return webhook(new Request('http://localhost/api/billing/webhook', { method: 'POST', body: raw, headers: { 'x-razorpay-signature': createHmac('sha256', secret).update(raw).digest('hex') } }));
  };

  it('does not acknowledge a paid top-up it could not store, so that Razorpay sends it again', async () => {
    expect((await send(body('payment.captured'))).status).toBe(500);
  });

  it('refuses a payment that is not signed with our secret before it reads anything', async () => {
    expect((await send(body('payment.captured'), 'other')).status).toBe(401);
    expect(h.transactions).toBe(0);
  });

  it('answers 200 to an event that is neither a subscription nor a one-time payment, without the database', async () => {
    expect((await send(body('order.paid'))).status).toBe(200);
    expect(h.transactions).toBe(0);
  });
});
