import { createHash } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const OTHER = '33333333-3333-4333-8333-333333333333';
const SALT = 'test-salt-only';
const KEY = 'TestKey01';
const REF = 'co_routereference000000000000001';
const h = vi.hoisted(() => ({
  connected: new Map<string, { merchantKey: string; salt: string }>(),
  receipts: new Map<string, { id: string; payload: Record<string, unknown> }>(),
  jobs: [] as { type: string; tenant: string; payload: string; dedupe: string; tx: number }[],
  claims: [] as number[],
  tx: 0,
  failTx: false,
  limited: false,
  dbCalls: 0,
}));

vi.mock('@/lib/payments/providers', () => {
  class PaymentProviderError extends Error {}
  return {
    PaymentProviderError,
    loadPayuSecrets: async (accountId: string) => {
      h.dbCalls += 1;
      const s = h.connected.get(accountId);
      if (!s) throw new PaymentProviderError('not_connected');
      return { ...s, merchantId: '8800001', clientId: 'c', clientSecret: 's', mode: 'test' };
    },
  };
});
vi.mock('@/lib/commerce/webhook-receipts', () => ({
  claimWebhookReceipt: async (_tx: unknown, input: { provider: string; receiptId: string; payload: Record<string, unknown> }) => {
    h.claims.push(h.tx);
    const key = `${input.provider}:${input.receiptId}`;
    const existing = h.receipts.get(key);
    if (existing) return { id: existing.id, duplicate: true };
    const id = `r${h.receipts.size + 1}`;
    h.receipts.set(key, { id, payload: input.payload });
    return { id, duplicate: false };
  },
}));
vi.mock('@/lib/db/prisma', () => ({
  getWorkerPrisma: () => ({
    $transaction: async (op: (tx: unknown) => Promise<unknown>) => {
      h.dbCalls += 1;
      if (h.failTx) throw new Error('db down');
      h.tx += 1;
      return op({
        $executeRaw: async (_s: TemplateStringsArray, type: string, tenant: string, payload: string, dedupe: string) => {
          h.jobs.push({ type, tenant, payload, dedupe, tx: h.tx });
          return 1;
        },
      });
    },
  }),
}));
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: () => ({ success: !h.limited }), rateLimitResponse: () => Response.json({}, { status: 429 }) }));

import { POST } from './route';

const base = { mihpayid: '403993715531077182', status: 'success', unmappedstatus: 'captured', key: KEY, txnid: 'txn001', amount: '499.00',
  productinfo: 'Payment', firstname: 'Test Buyer', email: 'buyer@example.com', phone: '9800000001', address1: '1 Test Street', udf1: REF };
function form(params: Record<string, string>, salt = SALT): string {
  const udfs = [10, 9, 8, 7, 6, 5, 4, 3, 2, 1].map((n) => params[`udf${n}`] ?? '');
  const input = [salt, params.status, ...udfs, params.email, params.firstname, params.productinfo, params.amount, params.txnid, params.key].join('|');
  return new URLSearchParams({ ...params, hash: createHash('sha512').update(input).digest('hex') }).toString();
}
const call = (raw: string, account = ACCOUNT, type = 'application/x-www-form-urlencoded') =>
  POST(new Request(`http://localhost/api/payments/payu/webhook/${account}`, { method: 'POST', body: raw, headers: { 'content-type': type } }),
    { params: Promise.resolve({ accountId: account }) });

beforeEach(() => {
  process.env.PAYU_ENABLED = 'true';
  h.connected = new Map([[ACCOUNT, { merchantKey: KEY, salt: SALT }], [OTHER, { merchantKey: 'OtherKey', salt: 'test-other-salt' }]]);
  h.receipts.clear();
  h.jobs = []; h.claims = []; h.tx = 0; h.failTx = false; h.limited = false; h.dbCalls = 0;
});
afterEach(() => { delete process.env.PAYU_ENABLED; });

it('answers 404 while PAYU_ENABLED is off, before touching the database', async () => {
  delete process.env.PAYU_ENABLED;
  expect((await call(form(base))).status).toBe(404);
  expect(h.dbCalls).toBe(0);
});

it('answers 401 alike for a bad uuid, an unconnected workspace, a bad hash and a key mismatch', async () => {
  expect((await call(form(base), 'not-a-uuid')).status).toBe(401);
  expect((await call(form(base), '44444444-4444-4444-8444-444444444444')).status).toBe(401);
  expect((await call(form(base, 'test-wrong-salt'))).status).toBe(401);
  expect((await call(form({ ...base, key: 'OtherKey' }, SALT))).status).toBe(401);
  // Signed with A's salt, posted to B's path.
  expect((await call(form(base), OTHER)).status).toBe(401);
  const tampered = new URLSearchParams(form(base)); tampered.set('amount', '1.00');
  expect((await call(tampered.toString())).status).toBe(401);
  expect(h.receipts.size).toBe(0);
  expect(h.jobs).toEqual([]);
});

it('refuses a body over the limit or one that is not a form with 400, and a flood with 429', async () => {
  expect((await call(`${form(base)}&pad=${'x'.repeat(70 * 1024)}`)).status).toBe(400);
  expect((await call(JSON.stringify(base), ACCOUNT, 'application/json')).status).toBe(400);
  h.limited = true;
  expect((await call(form(base))).status).toBe(429);
  expect(h.jobs).toEqual([]);
});

it('records the receipt and queues the job in one transaction, once per delivery, with no customer fields', async () => {
  const res = await call(form(base));
  expect(res.status).toBe(200);
  expect(h.jobs).toEqual([{ type: 'payments.payu_event', tenant: ACCOUNT, payload: JSON.stringify({ receiptId: 'r1' }), dedupe: 'payu-event:r1', tx: 1 }]);
  expect(h.claims).toEqual([1]);
  const [key, receipt] = [...h.receipts.entries()][0];
  expect(key).toBe(`payu:${ACCOUNT}:403993715531077182:success`);
  expect(receipt.payload).toEqual({ accountId: ACCOUNT, txnid: 'txn001', mihpayid: '403993715531077182', status: 'success', unmappedstatus: 'captured', udf1: REF, amountMinor: 49900 });
  expect(JSON.stringify(receipt.payload)).not.toMatch(/example\.com|9800000001|Test Buyer|Test Street/);
  // A redelivery queues nothing more.
  expect((await call(form(base))).status).toBe(200);
  expect(h.jobs).toHaveLength(1);
});

it('acknowledges an unknown status with nothing stored, and answers 500 when it cannot record the delivery', async () => {
  expect((await call(form({ ...base, status: 'refund' }))).status).toBe(200);
  expect(h.receipts.size).toBe(0);
  h.failTx = true;
  expect((await call(form(base))).status).toBe(500);
});
