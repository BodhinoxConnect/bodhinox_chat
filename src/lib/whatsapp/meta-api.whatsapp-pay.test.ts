import { afterEach, describe, expect, it, vi } from 'vitest';
import { getPaymentConfiguration, MetaApiError, sendOrderDetailsMessage } from './meta-api';

const json = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as Response;
afterEach(() => vi.unstubAllGlobals());

describe('sendOrderDetailsMessage', () => {
  it('posts an interactive message to the number and returns the wamid', async () => {
    const fetch = vi.fn().mockResolvedValue(json({ messages: [{ id: 'wamid.PAY' }] }));
    vi.stubGlobal('fetch', fetch);
    const interactive = { type: 'order_details', body: { text: 'Pay' }, action: { name: 'review_and_pay', parameters: {} } };
    await expect(sendOrderDetailsMessage({ phoneNumberId: '111', accessToken: 'TOKEN', to: '919800000000', interactive }))
      .resolves.toEqual({ messageId: 'wamid.PAY' });
    const [url, init] = fetch.mock.calls[0] as [string, RequestInit];
    expect(url).toMatch(/\/111\/messages$/);
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toEqual({ messaging_product: 'whatsapp', recipient_type: 'individual', to: '919800000000', type: 'interactive', interactive });
  });

  it('throws MetaApiError on a 4xx', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(json({ error: { message: 'bad', code: 131009 } }, 400)));
    const error = await sendOrderDetailsMessage({ phoneNumberId: '111', accessToken: 'T', to: '919800000000', interactive: {} }).catch((e) => e);
    expect(error).toBeInstanceOf(MetaApiError);
    expect(error).toMatchObject({ httpStatus: 400, code: 131009 });
  });
});

describe('getPaymentConfiguration', () => {
  const call = (body: unknown, status = 200) => {
    const fetch = vi.fn().mockResolvedValue(json(body, status));
    vi.stubGlobal('fetch', fetch);
    return { fetch, result: getPaymentConfiguration({ wabaId: '999', accessToken: 'T', name: 'acme-razorpay' }) };
  };

  it('maps Active, Needs_Connecting and Needs_Testing from a flat body', async () => {
    const { fetch, result } = call({ configuration_name: 'acme-razorpay', provider_name: 'RazorPay', status: 'Active' });
    await expect(result).resolves.toEqual({ status: 'active', provider: 'RazorPay' });
    expect(String(fetch.mock.calls[0][0])).toMatch(/\/999\/payment_configuration\/acme-razorpay$/);
    await expect(call({ configuration_name: 'acme-razorpay', provider_name: 'RazorPay', status: 'Needs_Connecting' }).result)
      .resolves.toEqual({ status: 'needs_connecting', provider: 'RazorPay' });
    await expect(call({ configuration_name: 'acme-razorpay', status: 'Needs_Testing' }).result)
      .resolves.toEqual({ status: 'needs_testing', provider: null });
  });

  it('reads the nested data[].payment_configurations[] envelope', async () => {
    const body = { data: [{ payment_configurations: [
      { configuration_name: 'other', provider_name: 'PayU', status: 'Active' },
      { configuration_name: 'acme-razorpay', provider_name: 'RazorPay', status: 'Active' },
    ] }] };
    await expect(call(body).result).resolves.toEqual({ status: 'active', provider: 'RazorPay' });
  });

  it('returns null when the name is not in the body, and status null when the status is unknown', async () => {
    await expect(call({ data: [{ configuration_name: 'other', status: 'Active' }] }).result).resolves.toBeNull();
    await expect(call({ configuration_name: 'acme-razorpay', provider_name: 'RazorPay', status: 'Weird' }).result)
      .resolves.toEqual({ status: null, provider: 'RazorPay' });
  });

  it('throws MetaApiError when Meta refuses', async () => {
    await expect(call({ error: { message: 'not found', code: 100 } }, 404).result).rejects.toBeInstanceOf(MetaApiError);
  });
});
