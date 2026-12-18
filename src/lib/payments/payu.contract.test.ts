import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fixtureBody, fixtureFetch, listProviderFixtures, loadProviderFixture } from '@/test/fixtures/providers';
import { clearPayuTokenCache, createPayuLink, fetchPayuLink, parsePayuWebhook, testCredentials, verifyPayuWebhookHash, type PayuSecrets } from './payu';

// Outbound and inbound contract for PayU payment links (v1.5-h): docs-derived responses replayed through the real
// client. Not verified against PayU; the fetch and transactions shapes are assumed (runbook: verify before switch-on).
const fx = (name: string) => loadProviderFixture('payu', name);
const SECRETS: PayuSecrets = {
  merchantKey: 'TestKey01', salt: 'test-salt-fixture', merchantId: '8800001', clientId: 'test-client-id', clientSecret: 'test-client-secret', mode: 'test',
};
const REF = 'co_fixturereference00000000000001';

function stub(...names: string[]) {
  const fetch = fixtureFetch(['token', ...names].map(fx));
  vi.stubGlobal('fetch', fetch);
  return fetch;
}
function signed(params: Record<string, string>): Record<string, string> {
  const udfs = [10, 9, 8, 7, 6, 5, 4, 3, 2, 1].map((n) => params[`udf${n}`] ?? '');
  const input = [SECRETS.salt, params.status, ...udfs, params.email, params.firstname, params.productinfo, params.amount, params.txnid, params.key].join('|');
  return { ...params, hash: createHash('sha512').update(input).digest('hex') };
}

describe('[PAY-01] PayU payment links contract (docs-derived)', () => {
  beforeEach(() => clearPayuTokenCache());
  afterEach(() => vi.unstubAllGlobals());

  it('has every case the batch names, each docs-derived', () => {
    const names = listProviderFixtures().filter(([p]) => p === 'payu').map(([, n]) => n).sort();
    expect(names).toEqual(['error-401', 'error-500', 'payment-link-create', 'payment-link-create-duplicate', 'payment-link-create-invalid',
      'payment-link-fetch-active', 'payment-link-transactions-success', 'token', 'webhook-failure', 'webhook-success']);
    for (const n of names) expect(fx(n).source).toBe('docs-derived');
    for (const n of ['payment-link-fetch-active', 'payment-link-transactions-success']) expect(fx(n).note).toMatch(/assumed/i);
  });

  it('gets a token and creates a link as documented', async () => {
    const fetch = stub('payment-link-create');
    const result = await createPayuLink(SECRETS, { amountMinor: 49900, currency: 'INR', referenceId: REF });
    expect(result).toEqual({ outcome: 'created', link: expect.objectContaining({ id: REF, status: 'created', amountMinor: 49900, referenceId: REF,
      shortUrl: 'https://u.payu.in/PAYUMN/fixture1', currency: 'INR', payments: [] }) });
    expect(fetch.calls[0]).toMatchObject({ url: 'https://uat-accounts.payu.in/oauth/token', method: 'POST' });
    expect(Object.fromEntries(new URLSearchParams(String(fetch.calls[0].body)))).toMatchObject(fx('token').request!.body as object);
    expect(fetch.calls[1]).toMatchObject({ url: 'https://uatoneapi.payu.in/payment-links', method: 'POST', body: expect.objectContaining(fx('payment-link-create').request!.body as object) });
    expect(fetch.calls[1].headers.merchantid).toBe('8800001');
  });

  it('maps the duplicate, invalid, 401 and 500 fixtures', async () => {
    const create = () => createPayuLink(SECRETS, { amountMinor: 49900, currency: 'INR', referenceId: REF });
    stub('payment-link-create-duplicate');
    expect(await create()).toEqual({ outcome: 'rejected', reason: 'duplicate_reference', httpStatus: 200 });
    clearPayuTokenCache(); stub('payment-link-create-invalid');
    expect(await create()).toEqual({ outcome: 'rejected', reason: 'invalid_request', httpStatus: 200 });
    clearPayuTokenCache(); stub('error-401');
    expect(await create()).toEqual({ outcome: 'rejected', reason: 'auth', httpStatus: 401 });
    clearPayuTokenCache(); stub('error-500');
    expect(await create()).toEqual({ outcome: 'unknown' });
  });

  it('reads an active link and its captured transaction as a paid ProviderLink', async () => {
    const fetch = stub('payment-link-fetch-active', 'payment-link-transactions-success');
    const link = await fetchPayuLink(SECRETS, REF);
    expect(link).toEqual({
      id: REF, shortUrl: 'https://u.payu.in/PAYUMN/fixture1', status: 'paid', amountMinor: 49900, amountPaidMinor: 49900, currency: 'INR',
      referenceId: REF, expireBy: expect.any(Number), payments: [{ paymentId: 'payu_403993715531077182', amountMinor: 49900, status: 'captured' }],
    });
    expect(fetch.calls.slice(1).map((c) => [c.method, c.url])).toEqual([
      ['GET', `https://uatoneapi.payu.in/payment-links/${REF}`], ['GET', `https://uatoneapi.payu.in/payment-links/${REF}/txns`]]);
  });

  it('checks a token as working', async () => {
    stub();
    expect(await testCredentials(SECRETS)).toEqual({ ok: true });
  });

  it('verifies and minimises the success and failure webhooks', () => {
    const success = signed(fixtureBody(fx('webhook-success')) as Record<string, string>);
    expect(verifyPayuWebhookHash(success, SECRETS.merchantKey, SECRETS.salt)).toBe(true);
    expect(parsePayuWebhook(success)).toEqual({ txnid: 'fixturetxn0001', mihpayid: '403993715531077182', status: 'success', unmappedstatus: 'captured', udf1: REF, amountMinor: 49900 });
    const failure = signed(fixtureBody(fx('webhook-failure')) as Record<string, string>);
    expect(verifyPayuWebhookHash(failure, SECRETS.merchantKey, SECRETS.salt)).toBe(true);
    expect(parsePayuWebhook(failure)).toMatchObject({ status: 'failure', mihpayid: '403993715531077183' });
    expect(JSON.stringify(parsePayuWebhook(success))).not.toMatch(/example\.com|9800000001|Test Buyer|Test Street/);
  });
});
