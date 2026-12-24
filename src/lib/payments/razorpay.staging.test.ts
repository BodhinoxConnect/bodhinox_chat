import { afterEach, describe, expect, it, vi } from 'vitest';
import { cancelPaymentLink, RazorpayError } from './razorpay';

// v1.1-a: staging only ever calls Razorpay with test keys.

const json = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as Response;
const live = { keyId: 'rzp_live_ABCDEF123456', keySecret: 'SECRET-VALUE' };
const test = { keyId: 'rzp_test_ABCDEF123456', keySecret: 'SECRET-VALUE' };
const body = { id: 'plink_Abc123', short_url: 'https://rzp.io/i/x', status: 'cancelled', amount: 1, amount_paid: 0, currency: 'INR', reference_id: 'r', expire_by: 0 };
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe('Razorpay keys in staging', () => {
  it('refuses a live key with RazorpayError(auth) before any request', async () => {
    vi.stubEnv('APP_ENV', 'staging');
    const fetch = vi.fn(async () => json(body));
    vi.stubGlobal('fetch', fetch);
    const error = await cancelPaymentLink({ ...live, id: 'plink_Abc123' }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RazorpayError);
    expect(error).toMatchObject({ reason: 'auth' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('uses a test key normally', async () => {
    vi.stubEnv('APP_ENV', 'staging');
    vi.stubGlobal('fetch', vi.fn(async () => json(body)));
    expect((await cancelPaymentLink({ ...test, id: 'plink_Abc123' })).status).toBe('cancelled');
  });

  it('APP_ENV unset: a live key works as before', async () => {
    vi.stubEnv('APP_ENV', '');
    const fetch = vi.fn(async () => json(body));
    vi.stubGlobal('fetch', fetch);
    expect((await cancelPaymentLink({ ...live, id: 'plink_Abc123' })).status).toBe('cancelled');
    expect(fetch).toHaveBeenCalledOnce();
  });
});
