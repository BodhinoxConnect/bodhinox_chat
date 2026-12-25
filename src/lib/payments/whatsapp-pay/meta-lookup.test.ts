import { afterEach, describe, expect, it, vi } from 'vitest';
import { getPaymentStatus, MetaApiError, sendOrderStatusMessage } from '@/lib/whatsapp/meta-api';

// Meta's documented payment lookup and order_status shapes (WhatsApp Payments API India), with fetch mocked.
const json = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as Response;
afterEach(() => vi.unstubAllGlobals());

const REF = 'wp_abcdefghijklmnopqrstuvwxyz012345';
const lookup = (body: unknown, status = 200) => {
  const fetch = vi.fn().mockResolvedValue(json(body, status));
  vi.stubGlobal('fetch', fetch);
  return { fetch, result: getPaymentStatus({ phoneNumberId: '111', accessToken: 'TOKEN', configurationName: 'acme-razorpay', referenceId: REF }) };
};

describe('getPaymentStatus', () => {
  it('reads a request with no attempt yet', async () => {
    const { fetch, result } = lookup({ payments: [{ reference_id: REF, status: 'pending', currency: 'INR', amount: { value: 49900, offset: 100 } }] });
    await expect(result).resolves.toEqual({ referenceId: REF, status: 'pending', amountMinor: 49900, currency: 'INR', transactions: [] });
    const [url, init] = fetch.mock.calls[0] as [string, RequestInit];
    expect(url).toMatch(/\/111\/payments\/acme-razorpay\/wp_abcdefghijklmnopqrstuvwxyz012345$/);
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer TOKEN');
  });

  it('reads a captured request with its success transaction', async () => {
    const { result } = lookup({ payments: [{
      reference_id: REF, status: 'captured', currency: 'INR', amount: { value: 49900, offset: 100 },
      transactions: [{ id: 'order_O1', pg_transaction_id: 'pay_P1', type: 'razorpay', status: 'success',
        amount: { value: 49900, offset: 100 }, method: { type: 'upi' } }],
    }] });
    await expect(result).resolves.toEqual({ referenceId: REF, status: 'captured', amountMinor: 49900, currency: 'INR',
      transactions: [{ orderId: 'order_O1', paymentId: 'pay_P1', status: 'success', method: 'upi' }] });
  });

  it('reads a pending request with a failed attempt, without Meta error text', async () => {
    const { result } = lookup({ payments: [{
      reference_id: REF, status: 'pending', currency: 'INR', amount: { value: 49900, offset: 100 },
      transactions: [{ id: 'order_O1', type: 'razorpay', status: 'failed', method: { type: 'upi' },
        error: { code: 'BAD_REQUEST_ERROR', reason: 'Customer +919800000000 declined' } }],
    }] });
    const value = await result;
    expect(value?.transactions).toEqual([{ orderId: 'order_O1', paymentId: null, status: 'failed', method: 'upi' }]);
    expect(JSON.stringify(value)).not.toMatch(/declined|9800000000|BAD_REQUEST/);
  });

  it('ignores an entry with another reference id, an offset other than 100 and malformed ids', async () => {
    await expect(lookup({ payments: [{ reference_id: 'wp_other', status: 'captured' }] }).result).resolves.toBeNull();
    await expect(lookup({}).result).resolves.toBeNull();
    const { result } = lookup({ payments: [{ reference_id: REF, status: 'weird', currency: 'inr', amount: { value: 499, offset: 1 },
      transactions: [{ id: '../order', pg_transaction_id: 'pay P1', status: 'odd', method: { type: 'UPI!' } }, null] }] });
    await expect(result).resolves.toEqual({ referenceId: REF, status: 'unknown', amountMinor: null, currency: null,
      transactions: [{ orderId: null, paymentId: null, status: 'unknown', method: null }] });
  });

  it('throws MetaApiError on a non-OK response', async () => {
    const error = await lookup({ error: { message: 'nope', code: 100 } }, 400).result.catch((e) => e);
    expect(error).toBeInstanceOf(MetaApiError);
    expect(error).toMatchObject({ httpStatus: 400, code: 100 });
  });
});

describe('sendOrderStatusMessage', () => {
  it.each(['processing', 'shipped', 'completed', 'canceled'] as const)('builds the documented %s payload', async (status) => {
    const fetch = vi.fn().mockResolvedValue(json({ messages: [{ id: 'wamid.ST' }] }));
    vi.stubGlobal('fetch', fetch);
    await expect(sendOrderStatusMessage({ phoneNumberId: '111', accessToken: 'T', to: '919800000000', referenceId: REF, status, bodyText: 'Thanks' }))
      .resolves.toEqual({ messageId: 'wamid.ST' });
    const [url, init] = fetch.mock.calls[0] as [string, RequestInit];
    expect(url).toMatch(/\/111\/messages$/);
    expect(JSON.parse(String(init.body))).toEqual({
      messaging_product: 'whatsapp', recipient_type: 'individual', to: '919800000000', type: 'interactive',
      interactive: { type: 'order_status', body: { text: 'Thanks' },
        action: { name: 'review_order', parameters: { reference_id: REF, order: { status } } } },
    });
  });

  it('truncates the description to 120 characters and uses recipientFields for a BSUID', async () => {
    const fetch = vi.fn().mockResolvedValue(json({ messages: [{ id: 'wamid.ST' }] }));
    vi.stubGlobal('fetch', fetch);
    await sendOrderStatusMessage({ phoneNumberId: '111', accessToken: 'T', to: 'IN.abc123', referenceId: REF, status: 'canceled',
      bodyText: 'Cancelled', description: 'x'.repeat(200) });
    const body = JSON.parse(String((fetch.mock.calls[0] as [string, RequestInit])[1].body));
    expect(body.recipient).toBe('IN.abc123');
    expect(body.to).toBeUndefined();
    expect(body.interactive.action.parameters.order.description).toHaveLength(120);
  });

  it('throws MetaApiError on a 4xx', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(json({ error: { message: 'bad', code: 131047 } }, 400)));
    const error = await sendOrderStatusMessage({ phoneNumberId: '111', accessToken: 'T', to: '919800000000', referenceId: REF, status: 'processing', bodyText: 'x' })
      .catch((e) => e);
    expect(error).toBeInstanceOf(MetaApiError);
  });
});
