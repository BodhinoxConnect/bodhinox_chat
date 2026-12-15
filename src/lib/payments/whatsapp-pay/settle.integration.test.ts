import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { encrypt } from '@/lib/whatsapp/encryption';

// Meta and Razorpay HTTP are the only fakes (mocked at the module boundary): rows, RLS, grants, intents,
// locks and the reconcile function are real PostgreSQL.
type Lookup = { referenceId: string; status: string; amountMinor: number | null; currency: string | null;
  transactions: Array<{ orderId: string | null; paymentId: string | null; status: string; method: string | null }> };
type Payment = { id: string; amountMinor: number; currency: string; status: string; captured: boolean; method: string | null;
  amountRefundedMinor: number; createdAt: number | null; orderId: string | null; notesReference: string | null };
const h = vi.hoisted(() => ({
  sendOrder: vi.fn<(args: { to: string }) => Promise<{ messageId: string }>>(),
  sendStatus: vi.fn<(args: { referenceId: string; status: string; bodyText: string }) => Promise<{ messageId: string }>>(),
  lookups: new Map<string, unknown>(),
  lookup: vi.fn(),
  payments: new Map<string, unknown>(),
  orders: new Map<string, unknown>(),
  fetchPayment: vi.fn(),
  fetchOrder: vi.fn(),
}));
vi.mock('@/lib/whatsapp/meta-api', async (orig) => ({
  ...(await orig<typeof import('@/lib/whatsapp/meta-api')>()),
  sendOrderDetailsMessage: h.sendOrder,
  sendOrderStatusMessage: h.sendStatus,
  getPaymentStatus: h.lookup,
}));
vi.mock('@/lib/payments/razorpay', async (orig) => ({
  ...(await orig<typeof import('../razorpay')>()),
  fetchPayment: h.fetchPayment,
  fetchOrder: h.fetchOrder,
}));

import { MetaApiError } from '@/lib/whatsapp/meta-api';
import { RazorpayError } from '../razorpay';
import { savePaymentProvider } from '../providers';
import { runReconcileSweep, scheduleReconcileSweeps } from '../reconcile-sweep';
import { WhatsAppPayError } from './errors';
import { handleWaPayEventJob, queueWaPayEvent } from './events';
import { cancelPayRequest, handlePayOrderStatusJob } from './order-status';
import { createWhatsAppPayRequest, getPayRequestView } from './requests';
import { verifyAndSettleWaPay } from './verify';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const accountA = randomUUID(), accountB = randomUUID(), accountC = randomUUID();
const adminA = randomUUID(), agentA = randomUUID(), ownerB = randomUUID(), limitedA = randomUUID();
const asAdminA: TenantContext = { accountId: accountA, userId: adminA, role: 'admin' };
const asAgentA: TenantContext = { accountId: accountA, userId: agentA, role: 'agent' };
const asB: TenantContext = { accountId: accountB, userId: ownerB, role: 'owner' };
const KEY_A = 'rzp_test_WpSettle0001';
const seed = String(Date.now()).slice(-9);
let owner: pg.Client;
let configA = '', configB = '';
let counter = 0;
const AMOUNT = 49_900;

const one = async (sql: string, params: unknown[]) => (await owner.query(sql, params)).rows[0];
const count = async (sql: string, params: unknown[]) => Number((await owner.query(sql, params)).rows[0].n);
const codeOf = (promise: Promise<unknown>) => promise.then(() => null, (e) => (e instanceof WhatsAppPayError ? e.code : String(e)));

async function conversation(): Promise<string> {
  const contact = randomUUID();
  await owner.query(`INSERT INTO contacts(id,account_id,user_id,name,phone) VALUES($1,$2,$3,'Payer',$4)`,
    [contact, accountA, adminA, `+9197${seed.slice(-6)}${String(++counter).padStart(2, '0')}`]);
  const conv = (await one(`INSERT INTO conversations(account_id,user_id,contact_id,status,whatsapp_config_id,assigned_agent_id)
    VALUES($1,$2,$3,'open',$4,$5) RETURNING id`, [accountA, adminA, contact, configA, agentA])).id as string;
  await owner.query(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id,created_at)
    VALUES($1,$2,'customer','text','hi',$3,now() - interval '1 hour')`, [accountA, conv, `wamid.in.${seed}.${++counter}`]);
  return conv;
}

/** A request sent into a fresh conversation in A (status 'sent', bubble stored). */
async function sentRequest(): Promise<{ id: string; reference: string; conv: string }> {
  const conv = await conversation();
  const result = await createWhatsAppPayRequest({
    accountId: accountA, userId: agentA, role: 'agent', conversationId: conv, clientRequestId: randomUUID(),
    amountMinor: AMOUNT, message: 'Please pay for your order', manual: true,
  });
  expect(result.request.status).toBe('sent');
  return { id: result.request.id, reference: result.request.reference_id, conv };
}

/** Meta reports the request captured, and Razorpay holds the payment (bound to the reference through its notes by default). */
function captured(reference: string, opts: { metaAmount?: number; rzpAmount?: number; notes?: boolean; metaOrder?: string; rzpOrder?: string | null } = {}): string {
  const paymentId = `pay_W${seed}${++counter}`;
  const orderId = opts.metaOrder ?? `order_W${seed}${counter}`;
  h.lookups.set(reference, { referenceId: reference, status: 'captured', amountMinor: opts.metaAmount ?? AMOUNT, currency: 'INR',
    transactions: [{ orderId, paymentId, status: 'success', method: 'upi' }] } satisfies Lookup);
  h.payments.set(paymentId, { id: paymentId, amountMinor: opts.rzpAmount ?? AMOUNT, currency: 'INR', status: 'captured', captured: true, method: 'upi',
    amountRefundedMinor: 0, createdAt: Math.floor(Date.now() / 1000), orderId: opts.rzpOrder === undefined ? orderId : opts.rzpOrder,
    notesReference: opts.notes === false ? null : reference } satisfies Payment);
  return paymentId;
}
const pending = (reference: string, transactions: Lookup['transactions'] = []) =>
  h.lookups.set(reference, { referenceId: reference, status: 'pending', amountMinor: AMOUNT, currency: 'INR', transactions } satisfies Lookup);

const requestRow = (id: string) => one(`SELECT status,failure_code,provider_payment_id,provider_order_id,order_status,paid_at,reconcile_checked_at
  FROM whatsapp_pay_requests WHERE id=$1`, [id]);
const chip = async (id: string) => (await one(`SELECT m.interactive_payload->>'status' AS status FROM messages m JOIN whatsapp_pay_requests r
  ON r.wa_message_id=m.message_id AND r.conversation_id=m.conversation_id WHERE r.id=$1`, [id]))?.status;
const paymentsFor = (id: string) => owner.query('SELECT settlement,provider_payment_id,amount_minor::int AS amount FROM customer_payments WHERE whatsapp_pay_request_id=$1', [id]).then((r) => r.rows);
const exceptionsFor = (accountId: string, subject: string) => owner.query(
  'SELECT kind,detail,status FROM payment_exceptions WHERE account_id=$1 AND subject_key=$2 ORDER BY created_at', [accountId, subject]).then((r) => r.rows);
const lookupsOf = (reference: string) => h.lookup.mock.calls.filter((c) => (c[0] as { referenceId: string }).referenceId === reference).length;
const statusSends = (reference: string, status?: string) => h.sendStatus.mock.calls
  .filter((c) => c[0].referenceId === reference && (!status || c[0].status === status)).length;

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('WhatsApp Pay verified settlement on PostgreSQL', { timeout: 180_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await one('SELECT current_database() AS name', [])).name)) throw new Error('Requires an isolated test database');
    const app = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (app[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'WP settle', 'test-only-hash' FROM unnest($1::uuid[]) x",
      [[adminA, agentA, ownerB, limitedA]]);
    await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'WP settle A',$2),($3,'WP settle B',$4),($5,'WP settle C',$4)",
      [accountA, adminA, accountB, ownerB, accountC]);
    await owner.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'admin'),($1,$3,'agent'),($4,$5,'owner'),($1,$6,'agent'),($7,$5,'owner')",
      [accountA, adminA, agentA, accountB, ownerB, limitedA, accountC]);
    // An agent limited to no channels (a scope row with no grants).
    await owner.query('INSERT INTO member_channel_scopes(account_id,user_id) VALUES($1,$2)', [accountA, limitedA]);
    const number = async (accountId: string, userId: string, suffix: string) => (await one(
      "INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,waba_id,access_token,status,is_default) VALUES($1,$2,$3,$4,$5,'connected',true) RETURNING id",
      [accountId, userId, `81${suffix}${seed}`, `82${suffix}${seed}`, encrypt('test-only-token')])).id as string;
    configA = await number(accountA, adminA, '1');
    configB = await number(accountB, ownerB, '2');
    await withTenant(asAdminA, (tx) => savePaymentProvider(tx, accountA, { keyId: KEY_A, keySecret: 'test-only-secret' }));
    await withTenant(asB, (tx) => savePaymentProvider(tx, accountB, { keyId: 'rzp_test_WpSettleB002', keySecret: 'test-only-secret-b' }));
    const address = JSON.stringify({ address_line1: '12 MG Road', city: 'Bengaluru', zone_code: 'KA', postal_code: '560001', country_code: 'IN' });
    await owner.query(`INSERT INTO whatsapp_pay_configs(account_id,whatsapp_config_id,enabled,configuration_name,goods_type,importer_name,importer_address,verified_status)
      VALUES($1,$2,true,'acme-razorpay','digital-goods','Acme Traders',$3,'active'),($4,$5,true,'b-razorpay','digital-goods','B Traders',$3,'active')`,
    [accountA, configA, address, accountB, configB]);
    await owner.query("INSERT INTO webhook_endpoints(account_id,url,secret,events) VALUES($1,'https://example.invalid/wp','test-only',ARRAY['order.paid'])", [accountA]);
  });

  beforeEach(() => {
    vi.stubEnv('WHATSAPP_PAY_ENABLED', 'true');
    for (const fn of [h.sendOrder, h.sendStatus, h.lookup, h.fetchPayment, h.fetchOrder]) fn.mockReset();
    h.sendOrder.mockImplementation(async () => ({ messageId: `wamid.wp.${seed}.${++counter}` }));
    h.sendStatus.mockImplementation(async () => ({ messageId: `wamid.st.${seed}.${++counter}` }));
    h.lookup.mockImplementation(async (args: { referenceId: string }) => h.lookups.get(args.referenceId)
      ?? { referenceId: args.referenceId, status: 'pending', amountMinor: AMOUNT, currency: 'INR', transactions: [] });
    h.fetchPayment.mockImplementation(async (args: { id: string }) => {
      const p = h.payments.get(args.id);
      if (!p) throw new RazorpayError('not_found', 404);
      return p;
    });
    h.fetchOrder.mockImplementation(async (args: { id: string }) => {
      const o = h.orders.get(args.id);
      if (!o) throw new RazorpayError('not_found', 404);
      return o;
    });
  });
  afterEach(() => vi.unstubAllEnvs());

  afterAll(async () => {
    if (owner) {
      await owner.query('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[accountA, accountB, accountC]]);
      await owner.query('DELETE FROM outbound_intents WHERE account_id=ANY($1::uuid[])', [[accountA, accountB, accountC]]);
      await owner.query('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[accountA, accountB, accountC]]);
      await owner.query('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[adminA, agentA, ownerB, limitedA]]);
      await owner.end();
    }
    await disconnectDatabases();
  });

  /** A captured status delivered through the webhook queue, then its job run as the worker would. */
  async function deliverCaptured(reference: string, paymentId: string): Promise<void> {
    await queueWaPayEvent(accountA, { status: 'captured', payment: { reference_id: reference, transaction: { id: 'order_x', pg_transaction_id: paymentId } } });
    const jobs = (await owner.query("SELECT payload FROM jobs WHERE tenant_id=$1 AND type='payments.whatsapp_pay_event' AND payload->>'referenceId'=$2",
      [accountA, reference])).rows;
    for (const job of jobs) await handleWaPayEventJob(accountA, job.payload);
  }

  it('(1) a captured webhook job settles once: payment row, paid request, chip, one alert and one processing status job', async () => {
    const req = await sentRequest();
    const paymentId = captured(req.reference);
    await deliverCaptured(req.reference, paymentId);
    expect(await paymentsFor(req.id)).toEqual([{ settlement: 'unattached', provider_payment_id: paymentId, amount: AMOUNT }]);
    const row = await requestRow(req.id);
    expect(row).toMatchObject({ status: 'paid', failure_code: null, provider_payment_id: paymentId, provider_order_id: expect.stringMatching(/^order_W/) });
    expect(row.paid_at).not.toBeNull();
    expect(await chip(req.id)).toBe('paid');
    expect(await count("SELECT count(*) AS n FROM notifications WHERE account_id=$1 AND type='payment_received' AND dedupe_key=$2", [accountA, `wapay:${req.id}:paid`])).toBe(1);
    expect(await count("SELECT count(*) AS n FROM jobs WHERE tenant_id=$1 AND type='payments.whatsapp_pay_order_status' AND dedupe_key=$2",
      [accountA, `wapay-status:${req.id}:processing`])).toBe(1);
    // The job row holds the reference and a hint only.
    const payload = (await one("SELECT payload FROM jobs WHERE tenant_id=$1 AND type='payments.whatsapp_pay_event' AND payload->>'referenceId'=$2", [accountA, req.reference])).payload;
    expect(payload).toEqual({ referenceId: req.reference, hint: 'captured' });
  });

  it('(2) a duplicate delivery and two concurrent verifications record one payment, one alert and one status job', async () => {
    const req = await sentRequest();
    const paymentId = captured(req.reference);
    await queueWaPayEvent(accountA, { status: 'captured', payment: { reference_id: req.reference, transaction: { pg_transaction_id: paymentId } } });
    await queueWaPayEvent(accountA, { status: 'captured', payment: { reference_id: req.reference, transaction: { pg_transaction_id: paymentId } } });
    expect(await count("SELECT count(*) AS n FROM jobs WHERE tenant_id=$1 AND type='payments.whatsapp_pay_event' AND payload->>'referenceId'=$2", [accountA, req.reference])).toBe(1);
    const outcomes = await Promise.all([verifyAndSettleWaPay(accountA, req.id, { hint: 'captured' }), verifyAndSettleWaPay(accountA, req.id, { hint: 'captured' })]);
    expect(outcomes.map((o) => o.kind).sort()).toEqual(['duplicate', 'unattached']);
    await handleWaPayEventJob(accountA, { referenceId: req.reference, hint: 'captured' });
    expect(await paymentsFor(req.id)).toHaveLength(1);
    expect(await count('SELECT count(*) AS n FROM notifications WHERE account_id=$1 AND dedupe_key=$2', [accountA, `wapay:${req.id}:paid`])).toBe(1);
    expect(await count("SELECT count(*) AS n FROM jobs WHERE tenant_id=$1 AND type='payments.whatsapp_pay_order_status' AND payload->>'requestId'=$2", [accountA, req.id])).toBe(1);
  });

  it('(3) a late pending or failed event never downgrades a paid request or its chip', async () => {
    const req = await sentRequest();
    await deliverCaptured(req.reference, captured(req.reference));
    pending(req.reference, [{ orderId: 'order_L1', paymentId: null, status: 'failed', method: 'upi' }]);
    await handleWaPayEventJob(accountA, { referenceId: req.reference, hint: 'failed' });
    await handleWaPayEventJob(accountA, { referenceId: req.reference, hint: 'pending' });
    expect(await requestRow(req.id)).toMatchObject({ status: 'paid', failure_code: null });
    expect(await chip(req.id)).toBe('paid');
  });

  it('(4) a failed attempt keeps the request open (attempt_failed, chip failed); a later capture still settles', async () => {
    const req = await sentRequest();
    pending(req.reference, [{ orderId: 'order_F1', paymentId: null, status: 'failed', method: 'upi' }]);
    await handleWaPayEventJob(accountA, { referenceId: req.reference, hint: 'failed' });
    expect(await requestRow(req.id)).toMatchObject({ status: 'sent', failure_code: 'attempt_failed' });
    expect(await chip(req.id)).toBe('failed');
    expect(await paymentsFor(req.id)).toEqual([]);
    await deliverCaptured(req.reference, captured(req.reference));
    expect(await requestRow(req.id)).toMatchObject({ status: 'paid', failure_code: null });
    expect(await chip(req.id)).toBe('paid');
  });

  describe('(5) mismatches open one exception each and credit nothing', () => {
    it('Meta amount differs from the request', async () => {
      const req = await sentRequest();
      captured(req.reference, { metaAmount: AMOUNT + 100 });
      await handleWaPayEventJob(accountA, { referenceId: req.reference, hint: 'captured' });
      await handleWaPayEventJob(accountA, { referenceId: req.reference, hint: 'captured' });
      expect(await exceptionsFor(accountA, `wapay:${req.id}`)).toEqual([{ kind: 'amount_mismatch', detail: 'meta_amount', status: 'open' }]);
      expect(await paymentsFor(req.id)).toEqual([]);
      expect(h.fetchPayment).not.toHaveBeenCalled();
      expect((await requestRow(req.id)).status).toBe('sent');
    });

    it('Razorpay amount differs from the request (payment row in exception, request not paid)', async () => {
      const req = await sentRequest();
      const paymentId = captured(req.reference, { rzpAmount: AMOUNT - 100 });
      await handleWaPayEventJob(accountA, { referenceId: req.reference, hint: 'captured' });
      expect(await paymentsFor(req.id)).toEqual([{ settlement: 'exception', provider_payment_id: paymentId, amount: AMOUNT - 100 }]);
      const paymentRowId = (await one('SELECT id FROM customer_payments WHERE provider_payment_id=$1', [paymentId])).id;
      expect(await exceptionsFor(accountA, `payment:${paymentRowId}`)).toEqual([{ kind: 'amount_mismatch', detail: 'request_amount', status: 'open' }]);
      expect(await requestRow(req.id)).toMatchObject({ status: 'sent', failure_code: 'payment_review', provider_payment_id: null });
      expect(await count('SELECT count(*) AS n FROM notifications WHERE account_id=$1 AND dedupe_key=$2', [accountA, `wapay:${req.id}:paid`])).toBe(0);
    });

    it('the lookup carries another reference', async () => {
      const req = await sentRequest();
      h.lookup.mockResolvedValueOnce(null);
      await handleWaPayEventJob(accountA, { referenceId: req.reference, hint: 'captured' });
      expect(await exceptionsFor(accountA, `wapay:${req.id}`)).toEqual([{ kind: 'payment_unmatched', detail: 'reference_mismatch', status: 'open' }]);
      expect(h.fetchPayment).not.toHaveBeenCalled();
    });

    it('the payment is not found under the tenant\'s keys', async () => {
      const req = await sentRequest();
      const paymentId = captured(req.reference);
      h.payments.delete(paymentId);
      await handleWaPayEventJob(accountA, { referenceId: req.reference, hint: 'captured' });
      expect(await exceptionsFor(accountA, `wapay:${req.id}`)).toEqual([{ kind: 'payment_unmatched', detail: 'payment_not_found', status: 'open' }]);
      expect(await paymentsFor(req.id)).toEqual([]);
    });

    it('the Razorpay order differs from Meta\'s', async () => {
      const req = await sentRequest();
      captured(req.reference, { metaOrder: 'order_MetaSide1', rzpOrder: 'order_RzpSide1' });
      await handleWaPayEventJob(accountA, { referenceId: req.reference, hint: 'captured' });
      expect(await exceptionsFor(accountA, `wapay:${req.id}`)).toEqual([{ kind: 'payment_unmatched', detail: 'order_mismatch', status: 'open' }]);
      expect(await paymentsFor(req.id)).toEqual([]);
    });

    it('the reference is unproven (no notes, order receipt and notes absent); proven by the order receipt it settles', async () => {
      const req = await sentRequest();
      const orderId = `order_U${seed}`;
      captured(req.reference, { notes: false, metaOrder: orderId });
      h.orders.set(orderId, { id: orderId, amountMinor: AMOUNT, currency: 'INR', status: 'paid', receipt: null, notesReference: null });
      await handleWaPayEventJob(accountA, { referenceId: req.reference, hint: 'captured' });
      expect(await exceptionsFor(accountA, `wapay:${req.id}`)).toEqual([{ kind: 'payment_unmatched', detail: 'reference_unproven', status: 'open' }]);
      expect(await paymentsFor(req.id)).toEqual([]);
      h.orders.set(orderId, { id: orderId, amountMinor: AMOUNT, currency: 'INR', status: 'paid', receipt: req.reference, notesReference: null });
      await handleWaPayEventJob(accountA, { referenceId: req.reference, hint: 'captured' });
      expect((await requestRow(req.id)).status).toBe('paid');
    });
  });

  it('(6) changed keys never reach Razorpay; a disconnected Razorpay opens not_connected', async () => {
    const req = await sentRequest();
    captured(req.reference);
    await owner.query("UPDATE whatsapp_pay_requests SET provider_key_id='rzp_test_OtherKey9999' WHERE id=$1", [req.id]);
    await handleWaPayEventJob(accountA, { referenceId: req.reference, hint: 'captured' });
    expect(await exceptionsFor(accountA, `wapay:${req.id}`)).toEqual([{ kind: 'merchant_changed', detail: 'key_changed', status: 'open' }]);
    expect(h.fetchPayment).not.toHaveBeenCalled();
    expect(await paymentsFor(req.id)).toEqual([]);

    const req2 = await sentRequest();
    captured(req2.reference);
    await owner.query("DELETE FROM payment_providers WHERE account_id=$1 AND provider='razorpay'", [accountA]);
    try {
      await handleWaPayEventJob(accountA, { referenceId: req2.reference, hint: 'captured' });
      expect(await exceptionsFor(accountA, `wapay:${req2.id}`)).toEqual([{ kind: 'merchant_changed', detail: 'not_connected', status: 'open' }]);
      expect(h.fetchPayment).not.toHaveBeenCalled();
    } finally {
      await withTenant(asAdminA, (tx) => savePaymentProvider(tx, accountA, { keyId: KEY_A, keySecret: 'test-only-secret' }));
    }
  });

  it('(7) one of our references with no row in this workspace is surfaced, never credited', async () => {
    const reference = `wp_${randomUUID().replace(/-/g, '')}`;
    await handleWaPayEventJob(accountA, { referenceId: reference, hint: 'captured' });
    await handleWaPayEventJob(accountA, { referenceId: reference, hint: 'pending' });
    expect(await exceptionsFor(accountA, `wapay:${reference}`)).toEqual([{ kind: 'payment_unmatched', detail: 'no_request_row', status: 'open' }]);
    expect(h.lookup).not.toHaveBeenCalled();
    await expect(handleWaPayEventJob(accountA, { referenceId: 'nope', hint: 'captured' })).rejects.toThrow(/contract/);
  });

  it('(8) tenancy: workspace B\'s job with A\'s reference finds nothing; the app role cannot update requests', async () => {
    const req = await sentRequest();
    captured(req.reference);
    await handleWaPayEventJob(accountB, { referenceId: req.reference, hint: 'captured' });
    expect(await exceptionsFor(accountB, `wapay:${req.reference}`)).toEqual([{ kind: 'payment_unmatched', detail: 'no_request_row', status: 'open' }]);
    expect(await exceptionsFor(accountA, `wapay:${req.reference}`)).toEqual([]);
    expect(await requestRow(req.id)).toMatchObject({ status: 'sent', provider_payment_id: null });
    expect(h.lookup).not.toHaveBeenCalled();
    await expect(withTenant(asAgentA, (tx) => tx.$executeRawUnsafe("UPDATE whatsapp_pay_requests SET status='paid' WHERE id=$1::uuid", req.id)))
      .rejects.toThrow(/permission denied/);
  });

  it('(9) a request carrying an order credits the order; an already-paid order opens duplicate_payment while the request is paid', async () => {
    const req = await sentRequest();
    const order = (await one(`INSERT INTO orders(account_id,source,contact_id,conversation_id,currency,subtotal_minor,total_minor,tax_inclusive,status)
      SELECT $1,'manual',c.contact_id,c.id,'INR',$3,$3,true,'awaiting_payment' FROM conversations c WHERE c.id=$2 RETURNING id`, [accountA, req.conv, AMOUNT])).id as string;
    await owner.query('UPDATE whatsapp_pay_requests SET order_id=$2 WHERE id=$1', [req.id, order]);
    const paymentId = captured(req.reference);
    await handleWaPayEventJob(accountA, { referenceId: req.reference, hint: 'captured' });
    expect(await one('SELECT status,amount_paid_minor::int AS paid FROM orders WHERE id=$1', [order])).toEqual({ status: 'paid', paid: AMOUNT });
    const payment = await one('SELECT id,settlement,order_id FROM customer_payments WHERE provider_payment_id=$1', [paymentId]);
    expect(payment).toMatchObject({ settlement: 'settled', order_id: order });
    expect(await count("SELECT count(*) AS n FROM jobs WHERE tenant_id=$1 AND type='commerce.issue_receipt' AND dedupe_key=$2", [accountA, `receipt:${payment.id}`])).toBe(1);
    expect(await count("SELECT count(*) AS n FROM jobs WHERE tenant_id=$1 AND type='webhook.delivery' AND dedupe_key LIKE $2", [accountA, `outbound-webhook:order.paid:${order}:%`])).toBe(1);
    expect((await requestRow(req.id)).status).toBe('paid');

    const req2 = await sentRequest();
    await owner.query('UPDATE whatsapp_pay_requests SET order_id=$2 WHERE id=$1', [req2.id, order]);
    const paymentId2 = captured(req2.reference);
    await handleWaPayEventJob(accountA, { referenceId: req2.reference, hint: 'captured' });
    const payment2 = await one('SELECT id,settlement FROM customer_payments WHERE provider_payment_id=$1', [paymentId2]);
    expect(payment2.settlement).toBe('exception');
    expect(await exceptionsFor(accountA, `payment:${payment2.id}`)).toEqual([{ kind: 'duplicate_payment', detail: null, status: 'open' }]);
    expect((await requestRow(req2.id)).status).toBe('paid');
    expect(await one('SELECT amount_paid_minor::int AS paid FROM orders WHERE id=$1', [order])).toEqual({ paid: AMOUNT });
  });

  it('(10) the sweep settles a missed webhook with a back-off, expires an unpaid request, and the reconcile function lists a WhatsApp-Pay-only workspace', async () => {
    const req = await sentRequest();
    captured(req.reference);
    await owner.query("UPDATE whatsapp_pay_requests SET sent_at=now() - interval '11 minutes', created_at=now() - interval '2 hours' WHERE id=$1", [req.id]);
    const late = await sentRequest();
    await owner.query(`UPDATE whatsapp_pay_requests SET sent_at=now() - interval '2 hours', created_at=now() - interval '3 hours',
      expires_at=now() - interval '10 minutes' WHERE id=$1`, [late.id]);
    const summary = await runReconcileSweep(accountA);
    expect(summary.requests).toBeGreaterThanOrEqual(2);
    expect((await requestRow(req.id)).status).toBe('paid');
    expect(await requestRow(late.id)).toMatchObject({ status: 'expired' });
    expect(await chip(late.id)).toBe('expired');
    const before = lookupsOf(late.reference);
    await runReconcileSweep(accountA);
    // Expired within the last day is still swept, but the back-off (a quarter of its age) holds the next lookup.
    expect(lookupsOf(late.reference)).toBe(before);

    // Workspace B: no links or refunds, one sent WhatsApp Pay request.
    await owner.query(`INSERT INTO whatsapp_pay_requests(account_id,reference_id,whatsapp_config_id,configuration_name,goods_type,currency,amount_minor,subtotal_minor,items,body_text,status,sent_at)
      VALUES($1,$2,$3,'b-razorpay','digital-goods','INR',100,100,'[{"name":"x","amount_minor":100,"quantity":1}]','x','sent',now())`,
    [accountB, `wp_${randomUUID().replace(/-/g, '')}`, configB]);
    await scheduleReconcileSweeps(Date.now(), true);
    expect(await count("SELECT count(*) AS n FROM jobs WHERE type='payments.reconcile_sweep' AND dedupe_key LIKE $1", [`rsweep:${accountB}:%`])).toBe(1);
  });

  it('(10b) cancelled / expired requests leave the sweep a day after their last event, even though the sweep stamps them', async () => {
    const old = await sentRequest();
    await owner.query(`UPDATE whatsapp_pay_requests SET status='expired', created_at=now() - interval '3 days', sent_at=now() - interval '3 days',
      last_event_at=now() - interval '25 hours', reconcile_checked_at=now() - interval '7 hours' WHERE id=$1`, [old.id]);
    const before = lookupsOf(old.reference);
    await runReconcileSweep(accountA);
    expect(lookupsOf(old.reference)).toBe(before);
    // A workspace whose only request is such a one is not queued for sweeps.
    await owner.query(`INSERT INTO whatsapp_pay_requests(account_id,reference_id,configuration_name,goods_type,currency,amount_minor,subtotal_minor,items,body_text,
        status,sent_at,created_at,last_event_at,reconcile_checked_at)
      VALUES($1,$2,'c-razorpay','digital-goods','INR',100,100,'[{"name":"x","amount_minor":100,"quantity":1}]','x','cancelled',
        now() - interval '3 days',now() - interval '3 days',now() - interval '25 hours',now() - interval '7 hours')`,
    [accountC, `wp_${randomUUID().replace(/-/g, '')}`]);
    // The stamp fires the updated_at trigger: updated_at is now, last_event_at is not.
    expect(await count('SELECT count(*) AS n FROM crm_accounts_for_payment_reconcile() WHERE account_id=$1', [accountC])).toBe(0);
  });

  it('(10c) a sent request older than 30 days whose expiry is still ahead is swept and settles', async () => {
    const req = await sentRequest();
    captured(req.reference);
    await owner.query(`UPDATE whatsapp_pay_requests SET created_at=now() - interval '40 days', sent_at=now() - interval '40 days',
      expires_at=now() + interval '30 days' WHERE id=$1`, [req.id]);
    await runReconcileSweep(accountA);
    expect((await requestRow(req.id)).status).toBe('paid');
  });

  it('(10d) a request under review is left out of the sweep: no repeated exception after it is resolved', async () => {
    const req = await sentRequest();
    captured(req.reference, { metaAmount: AMOUNT + 100 });
    await handleWaPayEventJob(accountA, { referenceId: req.reference, hint: 'captured' });
    expect(await requestRow(req.id)).toMatchObject({ status: 'sent', failure_code: 'payment_review' });
    await owner.query("UPDATE payment_exceptions SET status='resolved', resolution='dismissed', resolved_at=now() WHERE account_id=$1 AND subject_key=$2", [accountA, `wapay:${req.id}`]);
    await owner.query("UPDATE whatsapp_pay_requests SET sent_at=now() - interval '1 day', created_at=now() - interval '2 days', reconcile_checked_at=NULL WHERE id=$1", [req.id]);
    const before = lookupsOf(req.reference);
    await runReconcileSweep(accountA);
    expect(lookupsOf(req.reference)).toBe(before);
    expect(await count("SELECT count(*) AS n FROM payment_exceptions WHERE account_id=$1 AND subject_key=$2 AND status='open'", [accountA, `wapay:${req.id}`])).toBe(0);
  });

  it('(10e) a member limited away from the conversation\'s channel cannot see the request (route GET and actions answer 404)', async () => {
    const req = await sentRequest();
    expect(await withTenant(asAgentA, (tx) => getPayRequestView(tx, accountA, req.id))).toMatchObject({ id: req.id });
    expect(await withTenant({ accountId: accountA, userId: limitedA, role: 'agent' }, (tx) => getPayRequestView(tx, accountA, req.id))).toBeNull();
  });

  describe('(11) cancel', () => {
    it('sends order_status canceled once, cancels with chip and audit; a replay does not call Meta; a later capture still settles', async () => {
      const req = await sentRequest();
      const result = await cancelPayRequest(accountA, agentA, req.id);
      expect(result).toMatchObject({ cancelled: true, request: { status: 'cancelled' } });
      expect(statusSends(req.reference, 'canceled')).toBe(1);
      expect(h.sendStatus.mock.calls[0][0].bodyText).toBe('This payment request was cancelled.');
      expect(await one('SELECT status FROM outbound_intents WHERE idempotency_key=$1', [`${accountA}:whatsapp-pay:${req.id}:order-status:canceled`])).toEqual({ status: 'accepted' });
      expect(await requestRow(req.id)).toMatchObject({ status: 'cancelled', order_status: 'canceled' });
      expect(await chip(req.id)).toBe('cancelled');
      expect(await count("SELECT count(*) AS n FROM audit_logs WHERE account_id=$1 AND action='whatsapp_pay.cancelled' AND resource_id=$2 AND user_id=$3", [accountA, req.id, agentA])).toBe(1);
      expect(await count("SELECT count(*) AS n FROM messages WHERE conversation_id=$1 AND sender_type='agent' AND content_type='text' AND sender_id=$2", [req.conv, agentA])).toBe(1);

      expect(await codeOf(cancelPayRequest(accountA, agentA, req.id))).toBe('not_cancellable');
      expect(h.sendStatus).toHaveBeenCalledTimes(1);

      // Cancel after paid (a lost webhook or a race): the payment still settles.
      await deliverCaptured(req.reference, captured(req.reference));
      expect(await requestRow(req.id)).toMatchObject({ status: 'paid' });
      expect(await chip(req.id)).toBe('paid');
    });

    it('a request found captured settles instead of cancelling; one in progress is refused', async () => {
      const req = await sentRequest();
      captured(req.reference);
      const result = await cancelPayRequest(accountA, agentA, req.id);
      expect(result).toMatchObject({ cancelled: false, request: { status: 'paid' } });
      expect(statusSends(req.reference, 'canceled')).toBe(0);

      const busy = await sentRequest();
      pending(busy.reference, [{ orderId: 'order_B1', paymentId: null, status: 'pending', method: 'upi' }]);
      expect(await codeOf(cancelPayRequest(accountA, agentA, busy.id))).toBe('payment_in_progress');
      expect(h.sendStatus).not.toHaveBeenCalled();
    });

    it('Meta captured while Razorpay still shows it authorized, or a lookup status we do not know: refused as in progress, nothing sent', async () => {
      const req = await sentRequest();
      const paymentId = captured(req.reference);
      h.payments.set(paymentId, { ...(h.payments.get(paymentId) as Payment), status: 'authorized', captured: false });
      expect(await codeOf(cancelPayRequest(accountA, agentA, req.id))).toBe('payment_in_progress');
      const odd = await sentRequest();
      await owner.query("UPDATE whatsapp_pay_requests SET expires_at=now() - interval '1 hour' WHERE id=$1", [odd.id]);
      h.lookups.set(odd.reference, { referenceId: odd.reference, status: 'unknown', amountMinor: AMOUNT, currency: 'INR', transactions: [] } satisfies Lookup);
      expect(await codeOf(cancelPayRequest(accountA, agentA, odd.id))).toBe('payment_in_progress');
      expect(h.sendStatus).not.toHaveBeenCalled();
      expect(await requestRow(req.id)).toMatchObject({ status: 'sent', order_status: null });
      expect(await requestRow(odd.id)).toMatchObject({ status: 'sent', order_status: null });
    });

    it('a payment that settles while the cancel is being sent stays paid, with its order status still open', async () => {
      const req = await sentRequest();
      h.sendStatus.mockImplementationOnce(async () => {
        captured(req.reference);
        await verifyAndSettleWaPay(accountA, req.id, { hint: 'captured' });
        return { messageId: `wamid.st.${seed}.${++counter}` };
      });
      expect(await cancelPayRequest(accountA, agentA, req.id)).toMatchObject({ cancelled: false, request: { status: 'paid' } });
      expect(await requestRow(req.id)).toMatchObject({ status: 'paid', order_status: null });
      expect(await chip(req.id)).toBe('paid');
      expect(await count("SELECT count(*) AS n FROM audit_logs WHERE account_id=$1 AND action='whatsapp_pay.cancelled' AND resource_id=$2", [accountA, req.id])).toBe(0);
      await handlePayOrderStatusJob(accountA, { requestId: req.id, status: 'processing' });
      expect((await requestRow(req.id)).order_status).toBe('processing');
    });

    it('reports an unreachable provider as provider_unavailable, and lets a programming error through', async () => {
      const req = await sentRequest();
      h.lookup.mockRejectedValueOnce(new TypeError('fetch failed'));
      expect(await codeOf(cancelPayRequest(accountA, agentA, req.id))).toBe('provider_unavailable');
      h.lookup.mockRejectedValueOnce(new TypeError('x is undefined'));
      await expect(cancelPayRequest(accountA, agentA, req.id)).rejects.toBeInstanceOf(TypeError);
      expect(h.sendStatus).not.toHaveBeenCalled();
    });

    it('an uncertain cancel leaves the request sent with cancel_unknown and is never re-sent; a refusal changes nothing', async () => {
      const req = await sentRequest();
      h.sendStatus.mockRejectedValueOnce(new Error('socket hang up'));
      expect(await codeOf(cancelPayRequest(accountA, agentA, req.id))).toBe('cancel_uncertain');
      expect(await requestRow(req.id)).toMatchObject({ status: 'sent', failure_code: 'cancel_unknown' });
      expect(await codeOf(cancelPayRequest(accountA, agentA, req.id))).toBe('cancel_uncertain');
      expect(h.sendStatus).toHaveBeenCalledTimes(1);

      const refused = await sentRequest();
      h.sendStatus.mockRejectedValueOnce(new MetaApiError('bad', { httpStatus: 400, code: 131009 }));
      expect(await codeOf(cancelPayRequest(accountA, agentA, refused.id))).toBe('cancel_rejected');
      expect(await requestRow(refused.id)).toMatchObject({ status: 'sent', failure_code: null, order_status: null });
    });
  });

  it('(12) order statuses: processing once under replay, nothing after completed, a refusal is recorded and not retried', async () => {
    const req = await sentRequest();
    await deliverCaptured(req.reference, captured(req.reference));
    const job = { requestId: req.id, status: 'processing' };
    await handlePayOrderStatusJob(accountA, job);
    await handlePayOrderStatusJob(accountA, job);
    expect(statusSends(req.reference, 'processing')).toBe(1);
    expect(h.sendStatus.mock.calls[0][0].bodyText).toBe('We have received your payment. Thank you.');
    expect((await requestRow(req.id)).order_status).toBe('processing');
    const wamid = (await one('SELECT result->>\'messageId\' AS id FROM outbound_intents WHERE idempotency_key=$1',
      [`${accountA}:whatsapp-pay:${req.id}:order-status:processing`])).id;
    expect(await one('SELECT sender_type,content_type,status FROM messages WHERE conversation_id=$1 AND message_id=$2', [req.conv, wamid]))
      .toEqual({ sender_type: 'bot', content_type: 'text', status: 'sent' });
    await handlePayOrderStatusJob(accountA, { requestId: req.id, status: 'completed' });
    await handlePayOrderStatusJob(accountA, { requestId: req.id, status: 'shipped' });
    expect(statusSends(req.reference, 'completed')).toBe(1);
    expect(statusSends(req.reference, 'shipped')).toBe(0);
    expect((await requestRow(req.id)).order_status).toBe('completed');

    const other = await sentRequest();
    await deliverCaptured(other.reference, captured(other.reference));
    h.sendStatus.mockRejectedValueOnce(new MetaApiError('bad', { httpStatus: 400, code: 131047 }));
    await expect(handlePayOrderStatusJob(accountA, { requestId: other.id, status: 'processing' })).resolves.toBeUndefined();
    await expect(handlePayOrderStatusJob(accountA, { requestId: other.id, status: 'processing' })).resolves.toBeUndefined();
    expect(statusSends(other.reference, 'processing')).toBe(1);
    expect(await one('SELECT status FROM outbound_intents WHERE idempotency_key=$1', [`${accountA}:whatsapp-pay:${other.id}:order-status:processing`])).toEqual({ status: 'failed' });
    expect((await requestRow(other.id)).order_status).toBeNull();
    await expect(handlePayOrderStatusJob(accountA, { requestId: other.id, status: 'partially_shipped' })).rejects.toThrow(/contract/);
  });

  it('(12b) a blocked contact gets no processing status', async () => {
    const req = await sentRequest();
    captured(req.reference);
    await verifyAndSettleWaPay(accountA, req.id, { hint: 'captured' });
    await owner.query('UPDATE contacts SET blocked_at=now() WHERE id=(SELECT contact_id FROM conversations WHERE id=$1)', [req.conv]);
    await handlePayOrderStatusJob(accountA, { requestId: req.id, status: 'processing' });
    expect(statusSends(req.reference)).toBe(0);
    expect(await requestRow(req.id)).toMatchObject({ status: 'paid', order_status: null });
  });

  it('(13) with the switch off the event job and the sweep still settle an already-sent request', async () => {
    const viaJob = await sentRequest();
    const viaSweep = await sentRequest();
    vi.stubEnv('WHATSAPP_PAY_ENABLED', '');
    await deliverCaptured(viaJob.reference, captured(viaJob.reference));
    expect((await requestRow(viaJob.id)).status).toBe('paid');
    captured(viaSweep.reference);
    await owner.query("UPDATE whatsapp_pay_requests SET sent_at=now() - interval '11 minutes', created_at=now() - interval '2 hours' WHERE id=$1", [viaSweep.id]);
    await runReconcileSweep(accountA);
    expect((await requestRow(viaSweep.id)).status).toBe('paid');
  });
});
