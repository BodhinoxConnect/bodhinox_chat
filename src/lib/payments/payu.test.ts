import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearPayuTokenCache, createBody, createPayuLink, fetchPayuLink, fetchPayuLinkByReference, fromPayuAmount, istDateTime, parseIstDateTime,
  parsePayuWebhook, PayuError, testCredentials, toPayuAmount, verifyPayuWebhookHash, type PayuSecrets,
} from './payu';

const SECRETS: PayuSecrets = {
  merchantKey: 'TestKey01', salt: 'test-salt-value', merchantId: '8800001', clientId: 'test-client-id', clientSecret: 'test-client-secret-xyz', mode: 'test',
};
const REF = 'co_unitreference0000000000000001';
const TOKEN = 'test-token-abcdef123456';

type Handler = (url: string, init: RequestInit) => Response | Promise<Response>;
const calls: { url: string; init: RequestInit }[] = [];
function stub(handler: Handler) {
  calls.length = 0;
  vi.stubGlobal('fetch', vi.fn(async (input: string, init: RequestInit = {}) => {
    calls.push({ url: String(input), init });
    if (String(input).endsWith('/oauth/token')) return Response.json({ access_token: TOKEN, expires_in: 7199 });
    return handler(String(input), init);
  }));
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const apiCalls = () => calls.filter((c) => !c.url.endsWith('/oauth/token'));

beforeEach(() => clearPayuTokenCache());
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe('amounts and dates', () => {
  it('converts minor units to rupees and decimal strings back, never through float sums', () => {
    expect(toPayuAmount(149900)).toBe(1499);
    expect(toPayuAmount(1999)).toBe(19.99);
    expect(fromPayuAmount('40.00')).toBe(4000);
    expect(fromPayuAmount('40.5')).toBe(4050);
    expect(fromPayuAmount(1499)).toBe(149900);
    expect(fromPayuAmount('0.07')).toBe(7);
    for (const bad of ['1.005', '-1', '', 'abc', '1e3', ' ', null, undefined, -5, Number.NaN]) expect(fromPayuAmount(bad)).toBeNull();
    expect(() => toPayuAmount(0)).toThrow(PayuError);
    expect(() => toPayuAmount(1.5)).toThrow(PayuError);
  });

  it('formats and parses the IST expiry as exact inverses', () => {
    const date = new Date('2026-12-18T18:45:30Z');
    expect(istDateTime(date)).toBe('2026-12-19 00:15:30');
    expect(parseIstDateTime('2026-12-19 00:15:30')).toBe(date.getTime() / 1000);
    for (const ms of [86_400_000, 1766040000123, 1893456000000, 4102444799000]) {
      const d = new Date(Math.floor(ms / 1000) * 1000);
      expect(parseIstDateTime(istDateTime(d))).toBe(d.getTime() / 1000);
    }
    expect(parseIstDateTime('2026-02-31 10:00:00')).toBeNull();
    expect(parseIstDateTime('tomorrow')).toBeNull();
  });
});

describe('createPayuLink', () => {
  it('refuses a non-INR currency before any request', async () => {
    stub(() => json({}));
    await expect(createPayuLink(SECRETS, { amountMinor: 1000, currency: 'USD', referenceId: REF })).rejects.toMatchObject({ reason: 'invalid_request' });
    expect(calls).toEqual([]);
  });

  it('sends no customer, no redirect URLs, PayU delivery off and udf1 = our reference', () => {
    const body = createBody({ amountMinor: 49900, currency: 'INR', referenceId: REF, description: 'Order 7' }, Date.UTC(2026, 11, 18));
    expect(body).toMatchObject({ subAmount: 499, invoiceNumber: REF, currency: 'INR', source: 'API', isPartialPaymentAllowed: false, maxPaymentsAllowed: 1,
      viaEmail: false, viaSms: false, viaWhatsapp: false, udf: { udf1: REF } });
    expect(body).not.toHaveProperty('customer');
    expect(body).not.toHaveProperty('successURL');
    expect(body).not.toHaveProperty('failureURL');
    expect(body.expiryDate).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  });

  it('maps every outcome: created, duplicate, rejected, auth, rate limited and unknown', async () => {
    const run = async (handler: Handler) => { clearPayuTokenCache(); stub(handler); return createPayuLink(SECRETS, { amountMinor: 49900, currency: 'INR', referenceId: REF }); };
    expect(await run(() => json({ status: 0, result: { invoiceNumber: REF, paymentLink: 'https://u.payu.in/x1', totalAmount: 499, active: true, expiryDate: '2027-01-01 10:00:00' } })))
      .toEqual({ outcome: 'created', link: expect.objectContaining({ id: REF, shortUrl: 'https://u.payu.in/x1', status: 'created', amountMinor: 49900, referenceId: REF }) });
    const sent = apiCalls()[0];
    expect(sent.url).toBe('https://uatoneapi.payu.in/payment-links');
    expect(new Headers(sent.init.headers).get('authorization')).toBe(`Bearer ${TOKEN}`);
    expect(new Headers(sent.init.headers).get('merchantid')).toBe('8800001');
    expect(await run(() => json({ status: -1, message: 'Invoice number already exists', result: null }))).toEqual({ outcome: 'rejected', reason: 'duplicate_reference', httpStatus: 200 });
    expect(await run(() => json({ status: -1, message: 'subAmount is invalid', result: null }))).toEqual({ outcome: 'rejected', reason: 'invalid_request', httpStatus: 200 });
    expect(await run(() => json({ message: 'bad' }, 400))).toEqual({ outcome: 'rejected', reason: 'invalid_request', httpStatus: 400 });
    expect(await run(() => json({}, 401))).toEqual({ outcome: 'rejected', reason: 'auth', httpStatus: 401 });
    expect(await run(() => json({}, 429))).toEqual({ outcome: 'rejected', reason: 'rate_limited', httpStatus: 429 });
    expect(await run(() => json({}, 500))).toEqual({ outcome: 'unknown' });
    expect(await run(() => new Response('<html>busy</html>', { status: 200 }))).toEqual({ outcome: 'unknown' });
    expect(await run(() => { throw new TypeError('network'); })).toEqual({ outcome: 'unknown' });
    expect(await run(() => { throw new DOMException('timeout', 'TimeoutError'); })).toEqual({ outcome: 'unknown' });
    // A created answer for some other invoice is not ours: unknown, reconciled by reference.
    expect(await run(() => json({ status: 0, result: { invoiceNumber: 'co_otherreference00000000000000009', paymentLink: 'https://u.payu.in/x' } }))).toEqual({ outcome: 'unknown' });
  });

  it('refuses a token PayU will not issue as auth, and never puts a secret or the token in an error', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ error: 'invalid_client' }, 401)));
    const result = await createPayuLink(SECRETS, { amountMinor: 1000, currency: 'INR', referenceId: REF });
    expect(result).toEqual({ outcome: 'rejected', reason: 'auth', httpStatus: 401 });
    const errors: unknown[] = [];
    stub(() => json({ status: -1, message: `echo ${SECRETS.clientSecret} ${TOKEN}` }, 400));
    await fetchPayuLink(SECRETS, REF).catch((e) => errors.push(e));
    stub(() => json({}, 500));
    await fetchPayuLink(SECRETS, REF).catch((e) => errors.push(e));
    for (const e of errors) {
      const text = `${(e as Error).message} ${JSON.stringify(e)}`;
      for (const secret of [SECRETS.clientSecret, SECRETS.salt, TOKEN]) expect(text).not.toContain(secret);
    }
  });
});

describe('fetch and status', () => {
  const link = (over: Record<string, unknown> = {}) => ({ status: 0, result: { invoiceNumber: REF, paymentLink: 'https://u.payu.in/x1', totalAmount: '499.00', active: true, expiryDate: '2099-01-01 00:00:00', ...over } });
  const txns = (...items: Record<string, unknown>[]) => ({ status: 0, result: { data: items } });
  const read = async (linkBody: unknown, txnBody: unknown) => {
    stub((url) => (url.endsWith('/txns') ? json(txnBody) : json(linkBody)));
    return fetchPayuLink(SECRETS, REF);
  };

  it('derives paid, partially paid, created, expired and cancelled, and unknown when it cannot tell', async () => {
    expect((await read(link(), txns({ mihpayid: '101', status: 'success', amount: '499.00' }))).status).toBe('paid');
    expect((await read(link(), txns({ mihpayid: '101', status: 'pending', unmappedstatus: 'captured', amount: '499.00' }))).status).toBe('paid');
    expect((await read(link(), txns({ mihpayid: '101', status: 'success', amount: '100.00' }))).status).toBe('partially_paid');
    expect((await read(link(), txns({ mihpayid: '101', status: 'failure', amount: '499.00' }))).status).toBe('created');
    expect((await read(link({ active: false, expiryDate: '2020-01-01 00:00:00' }), txns())).status).toBe('expired');
    expect((await read(link({ active: false }), txns())).status).toBe('cancelled');
    // Still active after its expiry: expired once past the one-hour IST margin, created within it.
    expect((await read(link({ active: true, expiryDate: '2020-01-01 00:00:00' }), txns())).status).toBe('expired');
    const ist = (ms: number) => new Date(ms + 5.5 * 3600_000).toISOString().slice(0, 19).replaceAll('T', ' ');
    expect((await read(link({ active: true, expiryDate: ist(Date.now() - 10 * 60_000) }), txns())).status).toBe('created');
    // A captured payment still wins over an expiry.
    expect((await read(link({ active: true, expiryDate: '2020-01-01 00:00:00' }), txns({ mihpayid: '101', status: 'success', amount: '499.00' }))).status).toBe('paid');
    expect((await read(link({ active: 'yes' }), txns())).status).toBe('unknown');
    const paid = await read(link(), txns({ mihpayid: '101', status: 'success', amount: '499.00' }, { mihpayid: '102', status: 'bounced', amount: '499.00' }));
    expect(paid).toMatchObject({ id: REF, referenceId: REF, amountMinor: 49900, amountPaidMinor: 49900, currency: 'INR',
      payments: [{ paymentId: 'payu_101', amountMinor: 49900, status: 'captured' }, { paymentId: 'payu_102', amountMinor: 49900, status: 'failed' }] });
  });

  it('treats a transactions answer it cannot parse as unknown, and tries /transactions once on a 404 from /txns', async () => {
    await expect(read(link(), { status: 0, result: 'nope' })).rejects.toMatchObject({ reason: 'unknown' });
    await expect(read(link(), txns({ mihpayid: 'x', status: 'success', amount: '1.00' }))).rejects.toMatchObject({ reason: 'unknown' });
    stub((url) => (url.endsWith('/txns') ? json({}, 404) : url.endsWith('/transactions') ? json(txns()) : json(link())));
    expect((await fetchPayuLink(SECRETS, REF)).status).toBe('created');
    expect(apiCalls().map((c) => c.url.split('/').pop())).toEqual([REF, 'txns', 'transactions']);
    stub((url) => (url.endsWith(REF) ? json(link()) : json({}, 404)));
    await expect(fetchPayuLink(SECRETS, REF)).rejects.toMatchObject({ reason: 'unknown' });
  });

  it('fetchByReference returns null only on a definite not-found and throws on anything unclear', async () => {
    stub(() => json({ status: -1, message: 'Payment link not found' }, 404));
    expect(await fetchPayuLinkByReference(SECRETS, REF)).toBeNull();
    // A bare 404 (no PayU envelope, or one without a not-found message) is a route miss, not proof: never re-create on it.
    for (const handler of [() => json({}, 404), () => new Response('Not Found', { status: 404 }), () => json(null, 404), () => json({ message: 'Resource missing' }, 404)] as Handler[]) {
      stub(handler);
      await expect(fetchPayuLinkByReference(SECRETS, REF)).rejects.toMatchObject({ reason: 'unknown' });
    }
    stub(() => json({ status: -1, message: 'Invoice not found' }));
    expect(await fetchPayuLinkByReference(SECRETS, REF)).toBeNull();
    stub(() => json({ status: -1, message: 'Payment link does not exist' }, 400));
    expect(await fetchPayuLinkByReference(SECRETS, REF)).toBeNull();
    for (const handler of [() => json({}, 500), () => json({ status: 7 }), () => new Response('x'), () => json({}, 401)] as Handler[]) {
      stub(handler);
      await expect(fetchPayuLinkByReference(SECRETS, REF)).rejects.toBeInstanceOf(PayuError);
    }
  });
});

describe('token cache', () => {
  it('reuses the token until five minutes before expiry, then fetches a new one; a different secret never shares it', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-18T10:00:00Z'));
    stub(() => json({ status: 0, result: { invoiceNumber: REF, active: true, totalAmount: 1 } }));
    const tokenCalls = () => calls.filter((c) => c.url.endsWith('/oauth/token')).length;
    await fetchPayuLinkByReference(SECRETS, REF).catch(() => null);
    await fetchPayuLinkByReference(SECRETS, REF).catch(() => null);
    expect(tokenCalls()).toBe(1);
    expect(calls[0].url).toBe('https://uat-accounts.payu.in/oauth/token');
    const form = new URLSearchParams(String(calls[0].init.body));
    expect(Object.fromEntries(form)).toMatchObject({ grant_type: 'client_credentials', client_id: SECRETS.clientId, scope: 'create_payment_links update_payment_links read_payment_links' });
    vi.setSystemTime(new Date(Date.now() + (7199 - 299) * 1000));
    await fetchPayuLinkByReference(SECRETS, REF).catch(() => null);
    expect(tokenCalls()).toBe(2);
    await fetchPayuLinkByReference({ ...SECRETS, clientSecret: 'test-other-secret' }, REF).catch(() => null);
    expect(tokenCalls()).toBe(3);
  });

  it('testCredentials says ok, auth or unreachable and nothing else', async () => {
    stub(() => json({}));
    expect(await testCredentials(SECRETS)).toEqual({ ok: true });
    vi.stubGlobal('fetch', vi.fn(async () => json({}, 401)));
    expect(await testCredentials(SECRETS)).toEqual({ ok: false, reason: 'auth' });
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('down'); }));
    expect(await testCredentials(SECRETS)).toEqual({ ok: false, reason: 'unreachable' });
    expect(await testCredentials({ ...SECRETS, mode: 'other' as 'test' })).toEqual({ ok: false, reason: 'auth' });
  });
});

describe('webhook hash', () => {
  const base = { mihpayid: '403993715531077182', status: 'success', unmappedstatus: 'captured', key: 'TestKey01', txnid: 'txn001', amount: '499.00',
    productinfo: 'Payment', firstname: 'Test', email: 'buyer@example.com', phone: '9800000001', address1: '1 Test Street', udf1: REF };
  const sign = (p: Record<string, string>, salt = SECRETS.salt) => {
    const udfs = [10, 9, 8, 7, 6, 5, 4, 3, 2, 1].map((n) => p[`udf${n}`] ?? '');
    const s = [salt, p.status, ...udfs, p.email, p.firstname, p.productinfo, p.amount, p.txnid, p.key].join('|');
    return createHash('sha512').update((p.additionalCharges ? `${p.additionalCharges}|` : '') + s).digest('hex');
  };

  it('accepts the right hash and refuses a wrong salt, a wrong key or a length mismatch without throwing', () => {
    expect(verifyPayuWebhookHash({ ...base, hash: sign(base) }, 'TestKey01', SECRETS.salt)).toBe(true);
    expect(verifyPayuWebhookHash({ ...base, hash: sign(base).toUpperCase() }, 'TestKey01', SECRETS.salt)).toBe(true);
    expect(verifyPayuWebhookHash({ ...base, hash: sign(base, 'test-other-salt') }, 'TestKey01', SECRETS.salt)).toBe(false);
    expect(verifyPayuWebhookHash({ ...base, hash: sign(base) }, 'OtherKey', SECRETS.salt)).toBe(false);
    const otherKey = { ...base, key: 'OtherKey' };
    expect(verifyPayuWebhookHash({ ...otherKey, hash: sign(otherKey) }, 'TestKey01', SECRETS.salt)).toBe(false);
    expect(verifyPayuWebhookHash({ ...base, hash: sign(base).slice(0, 64) }, 'TestKey01', SECRETS.salt)).toBe(false);
    expect(verifyPayuWebhookHash({ ...base }, 'TestKey01', SECRETS.salt)).toBe(false);
    expect(verifyPayuWebhookHash({ ...base, amount: '1.00', hash: sign(base) }, 'TestKey01', SECRETS.salt)).toBe(false);
    expect(verifyPayuWebhookHash({ ...base, hash: sign(base) }, 'TestKey01', '')).toBe(false);
  });

  it('handles the additionalCharges variant', () => {
    const p = { ...base, additionalCharges: '10.00' };
    expect(verifyPayuWebhookHash({ ...p, hash: sign(p) }, 'TestKey01', SECRETS.salt)).toBe(true);
    expect(verifyPayuWebhookHash({ ...p, hash: sign(base) }, 'TestKey01', SECRETS.salt)).toBe(false);
  });

  it('keeps ids, status, udf1 and the amount only: never email, phone, name or address', () => {
    const parsed = parsePayuWebhook({ ...base, hash: sign(base) });
    expect(parsed).toEqual({ txnid: 'txn001', mihpayid: '403993715531077182', status: 'success', unmappedstatus: 'captured', udf1: REF, amountMinor: 49900 });
    const text = JSON.stringify(parsed);
    for (const v of ['buyer@example.com', '9800000001', 'Test Street', '"Test"']) expect(text).not.toContain(v);
    expect(parsePayuWebhook({ ...base, mihpayid: 'abc' })).toBeNull();
    expect(parsePayuWebhook({ ...base, txnid: 'bad txn' })).toBeNull();
    expect(parsePayuWebhook({ ...base, udf1: 'short' })?.udf1).toBeNull();
  });
});
