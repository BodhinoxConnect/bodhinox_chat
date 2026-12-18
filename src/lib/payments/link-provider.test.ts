import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearPayuTokenCache, PayuError } from './payu';
import { RazorpayError } from './razorpay';
import { linkProvider, providerFailure, type LinkSecrets } from './link-provider';

// Parity (v1.5-h): the Razorpay and PayU adapters give the links state machine the same outcomes and statuses.
const RZP: LinkSecrets = { provider: 'razorpay', keyId: 'rzp_test_Parity001', keySecret: 'test-secret', webhookSecret: null, mode: 'test' };
const PAYU: LinkSecrets = { provider: 'payu', merchantKey: 'TestKey01', salt: 'test-salt', merchantId: '8800001', clientId: 'test-client', clientSecret: 'test-secret', mode: 'test' };
const REF = 'co_parityreference000000000000001';
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** One fetch stub serving both providers' equivalent answers for a scenario. */
function serve(scenario: 'created' | 'duplicate' | 'rejected' | 'unknown') {
  vi.stubGlobal('fetch', vi.fn(async (input: string, init: RequestInit = {}) => {
    const url = String(input);
    if (url.endsWith('/oauth/token')) return json({ access_token: 'test-token', expires_in: 7199 });
    const isRzp = new URL(url).hostname === 'api.razorpay.com';
    const method = (init.method ?? 'GET').toUpperCase();
    if (method === 'GET') {
      // The lookup by reference after a duplicate.
      if (isRzp) return json({ payment_links: [{ id: 'plink_Parity001', reference_id: REF, status: 'created', amount: 49900, amount_paid: 0, currency: 'INR', short_url: 'https://rzp.io/i/p' }] });
      if (url.endsWith('/txns')) return json({ status: 0, result: { data: [] } });
      return json({ status: 0, result: { invoiceNumber: REF, paymentLink: 'https://u.payu.in/p', totalAmount: '499.00', active: true, expiryDate: '2099-01-01 00:00:00' } });
    }
    switch (scenario) {
      case 'created': return isRzp
        ? json({ id: 'plink_Parity001', reference_id: REF, status: 'created', amount: 49900, amount_paid: 0, currency: 'INR', short_url: 'https://rzp.io/i/p' })
        : json({ status: 0, result: { invoiceNumber: REF, paymentLink: 'https://u.payu.in/p', totalAmount: 499, active: true } });
      case 'duplicate': return isRzp
        ? json({ error: { description: 'reference_id already exists' } }, 400)
        : json({ status: -1, message: 'Invoice number already exists', result: null });
      case 'rejected': return isRzp ? json({ error: { description: 'amount invalid' } }, 400) : json({ status: -1, message: 'subAmount is invalid', result: null });
      case 'unknown': return json({}, 503);
    }
  }));
}

beforeEach(() => clearPayuTokenCache());
afterEach(() => vi.unstubAllGlobals());

describe('link provider parity', () => {
  it.each(['created', 'duplicate', 'rejected', 'unknown'] as const)('create gives the same outcome for %s', async (scenario) => {
    const outcomes = [];
    for (const s of [RZP, PAYU]) {
      clearPayuTokenCache();
      serve(scenario);
      const r = await linkProvider(s.provider).create(s, { amountMinor: 49900, currency: 'INR', referenceId: REF });
      outcomes.push(r.outcome === 'rejected' ? `${r.outcome}:${r.reason}` : r.outcome === 'created' ? `${r.outcome}:${r.link.status}:${r.link.amountMinor}` : r.outcome);
    }
    expect(outcomes[0]).toBe(outcomes[1]);
    expect(outcomes[0]).toBe({ created: 'created:created:49900', duplicate: 'rejected:duplicate_reference', rejected: 'rejected:invalid_request', unknown: 'unknown' }[scenario]);
  });

  it('a duplicate is adopted by a lookup by reference on both', async () => {
    for (const s of [RZP, PAYU]) {
      serve('duplicate');
      const found = await linkProvider(s.provider).fetchByReference(s, REF);
      expect(found).toMatchObject({ referenceId: REF, status: 'created', amountMinor: 49900 });
    }
  });

  it('maps a captured payment the same way, and keeps the id spaces apart', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ id: 'pay_Parity001', amount: 49900, currency: 'INR', status: 'captured', captured: true, method: 'upi', amount_refunded: 0, created_at: 1766040000 })));
    const rzp = await linkProvider('razorpay').payment(RZP, { paymentId: 'pay_Parity001', amountMinor: 49900, status: 'captured' });
    const payu = await linkProvider('payu').payment(PAYU, { paymentId: 'payu_123', amountMinor: 49900, status: 'captured' });
    expect([rzp.status, rzp.amountMinor, rzp.currency]).toEqual([payu.status, payu.amountMinor, payu.currency]);
    expect((await linkProvider('payu').payment(PAYU, { paymentId: 'payu_124', amountMinor: 49900, status: 'failed' })).status).toBe('failed');
    expect(linkProvider('razorpay').paymentIdPattern.test('payu_123')).toBe(false);
    expect(linkProvider('payu').paymentIdPattern.test('pay_Parity001')).toBe(false);
    // An adapter never runs with the other provider's credentials.
    await expect(linkProvider('payu').payment(RZP, { paymentId: 'payu_1', amountMinor: 1, status: 'captured' })).rejects.toBeInstanceOf(PayuError);
  });

  it('providerFailure recognises both error classes and nothing else', () => {
    expect(providerFailure(new RazorpayError('invalid_request', 400))).toEqual({ reason: 'invalid_request', httpStatus: 400 });
    expect(providerFailure(new PayuError('unknown', null))).toEqual({ reason: 'unknown', httpStatus: null });
    expect(providerFailure(new Error('x'))).toBeNull();
  });
});
