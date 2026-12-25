import { describe, expect, it } from 'vitest';
import { orderDue, orderSettlementPlan, settlePaymentTx, type VerifiedPayment } from './settle';
import { allowedResolutions } from './exceptions';
import { stableUuid } from './ledger';

const order = (status: string, extra: Partial<{ total_minor: number | null; subtotal_minor: number; amount_paid_minor: number; currency: string;
  payment_method: string; paid_at: Date | null }> = {}) => ({
  status, currency: 'INR', total_minor: 10_000, subtotal_minor: 10_000, amount_paid_minor: 0, ...extra,
});
const pay = (amountMinor = 10_000, currency = 'INR') => ({ amountMinor, currency });

describe('orderSettlementPlan (design E9)', () => {
  it('credits exactly the amount due on an order still taking payment', () => {
    for (const status of ['new', 'confirmed', 'awaiting_payment']) expect(orderSettlementPlan(order(status), pay())).toBe('credit');
    expect(orderSettlementPlan(order('expired'), pay())).toBe('late');
  });

  it('computes the due at settle time from the order itself', () => {
    expect(orderDue(order('awaiting_payment', { amount_paid_minor: 4_000 }))).toBe(6_000);
    // A legacy cart without a total is due its subtotal.
    expect(orderDue(order('new', { total_minor: null, subtotal_minor: 2_500 }))).toBe(2_500);
    expect(orderSettlementPlan(order('awaiting_payment', { amount_paid_minor: 4_000 }), pay(6_000))).toBe('credit');
    expect(orderSettlementPlan(order('awaiting_payment', { amount_paid_minor: 4_000 }), pay(10_000))).toBe('amount_mismatch');
    expect(orderSettlementPlan(order('awaiting_payment'), pay(9_999))).toBe('amount_mismatch');
    expect(orderSettlementPlan(order('awaiting_payment', { amount_paid_minor: 10_000 }), pay())).toBe('duplicate_payment');
  });

  it('credits the cash of a cash-on-delivery order once shipped, but never twice', () => {
    for (const status of ['confirmed', 'dispatched', 'fulfilled'])
      expect(orderSettlementPlan(order(status, { payment_method: 'cod', paid_at: null }), pay())).toBe('credit');
    const paidAt = new Date('2026-11-14T00:00:00Z');
    expect(orderSettlementPlan(order('dispatched', { payment_method: 'cod', paid_at: paidAt, amount_paid_minor: 10_000 }), pay())).toBe('duplicate_payment');
    expect(orderSettlementPlan(order('dispatched', { payment_method: 'online', paid_at: null }), pay())).toBe('duplicate_payment');
    expect(orderSettlementPlan(order('dispatched', { payment_method: 'cod', paid_at: null }), pay(9_000))).toBe('amount_mismatch');
    // Less than the amount due is credited only against a pay-now offer (creditCodPrepaidTx), never by this plan.
    expect(orderSettlementPlan(order('confirmed', { payment_method: 'cod', paid_at: null }), pay(9_500))).toBe('amount_mismatch');
  });

  it('never credits a closed, paid or foreign-currency order', () => {
    expect(orderSettlementPlan(order('cancelled'), pay())).toBe('payment_on_closed_order');
    for (const status of ['paid', 'dispatched', 'fulfilled', 'payment_review']) expect(orderSettlementPlan(order(status), pay())).toBe('duplicate_payment');
    expect(orderSettlementPlan(order('awaiting_payment'), pay(10_000, 'USD'))).toBe('currency_mismatch');
  });
});

describe('exception resolutions', () => {
  it('closes held money only by refund, or restock for a late payment without stock', () => {
    expect(allowedResolutions('late_payment_no_stock')).toEqual(['refunded', 'restocked']);
    for (const kind of ['late_payment_slot_lost', 'payment_on_closed_order', 'duplicate_payment', 'amount_mismatch', 'currency_mismatch'] as const)
      expect(allowedResolutions(kind)).toEqual(['refunded']);
    for (const kind of ['merchant_changed', 'payment_unmatched', 'refund_unknown', 'refund_failed'] as const) expect(allowedResolutions(kind)).toEqual(['dismissed']);
  });
});

describe('stableUuid', () => {
  it('maps one request to one uuid-shaped id', () => {
    const id = stableUuid('refund:a:b:c');
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(stableUuid('refund:a:b:c')).toBe(id);
    expect(stableUuid('refund:a:b:d')).not.toBe(id);
  });
});

describe('settlePaymentTx source', () => {
  const base: VerifiedPayment = {
    accountId: '00000000-0000-4000-8000-000000000001', paymentLinkId: null, providerPaymentId: 'pay_P1', providerKeyId: null,
    providerAccountId: null, amountMinor: 100, currency: 'INR', status: 'captured', method: null, capturedAt: null,
  };
  const noDb = new Proxy({}, { get: () => () => { throw new Error('no database call expected'); } }) as never;

  it('skips a verified payment with neither or both of a link and a WhatsApp Pay request, before any write', async () => {
    await expect(settlePaymentTx(noDb, base)).resolves.toEqual({ kind: 'skipped', reason: 'invalid_payment' });
    await expect(settlePaymentTx(noDb, { ...base, paymentLinkId: '00000000-0000-4000-8000-000000000002', whatsappPayRequestId: '00000000-0000-4000-8000-000000000003' }))
      .resolves.toEqual({ kind: 'skipped', reason: 'invalid_payment' });
  });

  it('records a PayU link payment as source payu and checks the PayU merchant key (v1.5-h)', async () => {
    const link = { id: '00000000-0000-4000-8000-000000000002', account_id: base.accountId, provider: 'payu', reference_id: 'co_x', amount_minor: BigInt(100),
      currency: 'INR', order_id: null, appointment_id: null, provider_key_id: 'TestKey01', status: 'paid' };
    const sql: { text: string; values: unknown[] }[] = [];
    const tx = {
      $queryRawUnsafe: async () => [link],
      $executeRaw: async (s: TemplateStringsArray, ...values: unknown[]) => { sql.push({ text: s.join('?'), values }); return 1; },
      $queryRaw: async (s: TemplateStringsArray, ...values: unknown[]) => {
        const text = s.join('?');
        sql.push({ text, values });
        if (text.includes('FROM customer_payments')) return [{ id: 'cp1', status: 'captured', settlement: 'pending', amount_minor: BigInt(100), currency: 'INR' }];
        if (text.includes('FROM payment_providers')) return [{ key_id: 'TestKey01' }];
        return [];
      },
    } as never;
    const payu = { ...base, paymentLinkId: link.id, providerPaymentId: 'payu_403993715531077182' };
    await expect(settlePaymentTx(tx, payu)).resolves.toEqual({ kind: 'unattached', paymentId: 'cp1' });
    expect(sql.find((q) => q.text.includes('INSERT INTO customer_payments'))!.values[1]).toBe('payu');
    expect(sql.find((q) => q.text.includes('FROM payment_providers'))!.values).toContain('payu');
    // A Razorpay id on a PayU link (or the reverse), or a PayU id for WhatsApp Pay, is refused before any write.
    sql.length = 0;
    await expect(settlePaymentTx(tx, { ...payu, providerPaymentId: 'pay_P1' })).resolves.toEqual({ kind: 'skipped', reason: 'invalid_payment' });
    await expect(settlePaymentTx(noDb, { ...base, whatsappPayRequestId: link.id, providerPaymentId: 'payu_1' })).resolves.toEqual({ kind: 'skipped', reason: 'invalid_payment' });
    await expect(settlePaymentTx(noDb, { ...payu, providerPaymentId: 'payu_12a' })).resolves.toEqual({ kind: 'skipped', reason: 'invalid_payment' });
    expect(sql.some((q) => q.text.includes('INSERT'))).toBe(false);
  });
});
