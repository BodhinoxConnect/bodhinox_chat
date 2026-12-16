import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { WEBHOOK_SAMPLE_DATA } from '@/lib/webhooks/samples';
import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { withJobScope } from '@/lib/jobs/scope';
import { encrypt } from '@/lib/whatsapp/encryption';

// WhatsApp Pay asked for by flows, bookings and shop orders (v2.1-c) on PostgreSQL. Meta and Razorpay HTTP
// are the only fakes: rows, RLS, grants, locks, intents, jobs and the flow engine are real.
const h = vi.hoisted(() => ({
  sendOrder: vi.fn(), sendStatus: vi.fn(), sendText: vi.fn(), lookups: new Map<string, unknown>(), lookup: vi.fn(),
  payments: new Map<string, unknown>(), fetchPayment: vi.fn(), createLink: vi.fn(), createRefund: vi.fn(),
}));
vi.mock('@/lib/whatsapp/meta-api', async (orig) => ({
  ...(await orig<typeof import('@/lib/whatsapp/meta-api')>()),
  sendOrderDetailsMessage: h.sendOrder, sendOrderStatusMessage: h.sendStatus, getPaymentStatus: h.lookup, sendTextMessage: h.sendText,
}));
vi.mock('@/lib/payments/razorpay', async (orig) => ({
  ...(await orig<typeof import('../razorpay')>()),
  fetchPayment: h.fetchPayment, createPaymentLink: h.createLink, createRefund: h.createRefund, fetchPaymentLinkByReference: async () => null,
}));

import { createCheckoutLinkJob, expireReservation } from '@/lib/commerce/checkout';
import { loadOrderView } from '@/lib/commerce/storefront';
import { dispatchInboundToFlows } from '@/lib/flows/engine';
import { MetaApiError } from '@/lib/whatsapp/meta-api';
import { createPaymentLinkRecord, PaymentLinkError } from '../links';
import { savePaymentProvider } from '../providers';
import { runReconcileSweep } from '../reconcile-sweep';
import { handleRefundJob, requestRefund } from '../refunds';
import { handleWaPayEventJob } from './events';
import { cancelPayRequest, recheckPayRequest } from './order-status';
import { createWhatsAppPayRequest, getPayRequestView, listPayRequests } from './requests';
import { appointmentPayInChatReference, checkoutPayInChatReference, handlePayCancelJob, requestPayInChat, type PayInChatInput } from './system';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;
process.env.APP_URL ??= 'https://app.example.test';

const A = randomUUID(), B = randomUUID();
const adminA = randomUUID(), agentA = randomUUID(), limitedA = randomUUID(), ownerB = randomUUID();
const asAdminA: TenantContext & { userId: string } = { accountId: A, userId: adminA, role: 'admin' };
const asAgentA: TenantContext = { accountId: A, userId: agentA, role: 'agent' };
const asLimitedA: TenantContext = { accountId: A, userId: limitedA, role: 'agent' };
const asB: TenantContext = { accountId: B, userId: ownerB, role: 'owner' };
const scope = <T>(fn: () => Promise<T>) => withJobScope({ accountId: A, role: 'owner' }, fn);
const seed = String(Date.now()).slice(-9);
const AMOUNT = 49_900;
const flow = randomUUID();
let owner: pg.Client;
let configA = '', configB = '', hookActive = '', variant = '';
let n = 0;

const one = async (sql: string, params: unknown[]) => (await owner.query(sql, params)).rows[0];
const count = async (sql: string, params: unknown[]) => Number((await owner.query(`SELECT count(*) AS n FROM ${sql}`, params)).rows[0].n);
const requestOf = (reference: string) => one('SELECT * FROM whatsapp_pay_requests WHERE reference_id=$1', [reference]);
const worker = <T>(op: (tx: TenantTransaction) => Promise<T>) => withTenant({ accountId: A, role: 'owner' }, op, getWorkerPrisma());

async function conversation(account = A): Promise<{ conv: string; contact: string }> {
  const contact = randomUUID(), user = account === A ? adminA : ownerB;
  await owner.query("INSERT INTO contacts(id,account_id,user_id,name,phone) VALUES($1,$2,$3,'Payer',$4)",
    [contact, account, user, `+9196${seed.slice(-5)}${String(++n).padStart(3, '0')}`]);
  const conv = (await one("INSERT INTO conversations(account_id,user_id,contact_id,status,whatsapp_config_id) VALUES($1,$2,$3,'open',$4) RETURNING id",
    [account, user, contact, account === A ? configA : configB])).id as string;
  await owner.query(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id,created_at)
    VALUES($1,$2,'customer','text','hi',$3,now() - interval '1 hour')`, [account, conv, `wamid.in.${seed}.${++n}`]);
  return { conv, contact };
}

/** A priced order awaiting payment, from a WhatsApp cart by default. */
async function order(at: { conv: string; contact: string }, over: { source?: string; attempt?: number; account?: string } = {}): Promise<string> {
  const id = (await one(`INSERT INTO orders(account_id,source,contact_id,conversation_id,currency,subtotal_minor,total_minor,tax_inclusive,status,priced_at,
      checkout_attempt,reservation_expires_at) VALUES($1,$2,$3,$4,'INR',$5,$5,true,'awaiting_payment',now(),$6,now() + interval '20 minutes') RETURNING id`,
  [over.account ?? A, over.source ?? 'whatsapp', at.contact, at.conv, AMOUNT, over.attempt ?? 1])).id as string;
  if (!over.account) await owner.query(`INSERT INTO order_items(account_id,order_id,variant_id,sku,name,quantity,unit_price_minor,currency,line_total_minor)
    VALUES($1,$2,$3,'ASH','Ashwagandha',1,$4,'INR',$4)`, [A, id, variant, AMOUNT]);
  return id;
}

const ask = (at: { conv: string }, over: Partial<PayInChatInput> = {}) => requestPayInChat({
  accountId: A, conversationId: at.conv, referenceId: checkoutPayInChatReference(randomUUID(), 1), currency: 'INR',
  bill: { amountMinor: AMOUNT, description: 'Ashwagandha' }, message: 'Please pay here', expireBy: new Date(Date.now() + 3_600_000), ...over,
});

/** Meta and Razorpay now report the request paid. */
function captured(reference: string, amount = AMOUNT): string {
  const id = `pay_S${seed}${++n}`, orderId = `order_S${seed}${n}`;
  h.lookups.set(reference, { referenceId: reference, status: 'captured', amountMinor: amount, currency: 'INR',
    transactions: [{ orderId, paymentId: id, status: 'success', method: 'upi' }] });
  h.payments.set(id, { id, amountMinor: amount, currency: 'INR', status: 'captured', captured: true, method: 'upi', amountRefundedMinor: 0,
    createdAt: Math.floor(Date.now() / 1000), orderId, notesReference: reference });
  return id;
}
const paid = (reference: string) => scope(() => handleWaPayEventJob(A, { referenceId: reference, hint: 'captured' }));

/** A customer starts the flow; returns the run waiting on its payment step. */
async function startFlow() {
  const at = await conversation();
  await scope(() => dispatchInboundToFlows({ accountId: A, userId: adminA, contactId: at.contact, conversationId: at.conv, isFirstInboundMessage: false,
    message: { kind: 'text', text: `paynow${seed}`, meta_message_id: `wamid.${randomUUID()}` } }));
  const run = (await one('SELECT id FROM flow_runs WHERE conversation_id=$1', [at.conv])).id as string;
  return { ...at, run, request: await one('SELECT * FROM whatsapp_pay_requests WHERE flow_run_id=$1', [run]) };
}
const runRow = (id: string) => one('SELECT status,current_node_key FROM flow_runs WHERE id=$1', [id]);

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('WhatsApp Pay for flows, bookings and orders on PostgreSQL', { timeout: 180_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await one('SELECT current_database() AS name', [])).name)) throw new Error('Requires an isolated test database');
    const app = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (app[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'WP system', 'test-only-hash' FROM unnest($1::uuid[]) x",
      [[adminA, agentA, limitedA, ownerB]]);
    await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'WP system A',$2),($3,'WP system B',$4)", [A, adminA, B, ownerB]);
    await owner.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'admin'),($1,$3,'agent'),($1,$4,'agent'),($5,$6,'owner')",
      [A, adminA, agentA, limitedA, B, ownerB]);
    // An agent limited to no channels (a scope row with no grants).
    await owner.query('INSERT INTO member_channel_scopes(account_id,user_id) VALUES($1,$2)', [A, limitedA]);
    const number = async (account: string, user: string, k: string) => (await one(
      "INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,waba_id,access_token,status,is_default) VALUES($1,$2,$3,$4,$5,'connected',true) RETURNING id",
      [account, user, `71${k}${seed}`, `72${k}${seed}`, encrypt('test-only-token')])).id as string;
    configA = await number(A, adminA, '1');
    configB = await number(B, ownerB, '2');
    await withTenant(asAdminA, (tx) => savePaymentProvider(tx, A, { keyId: 'rzp_test_WpSystem001', keySecret: 'test-only-secret' }));
    await withTenant(asB, (tx) => savePaymentProvider(tx, B, { keyId: 'rzp_test_WpSystem002', keySecret: 'test-only-secret-b' }));
    const address = JSON.stringify({ address_line1: '12 MG Road', city: 'Bengaluru', zone_code: 'KA', postal_code: '560001', country_code: 'IN' });
    await owner.query(`INSERT INTO whatsapp_pay_configs(account_id,whatsapp_config_id,enabled,configuration_name,goods_type,importer_name,importer_address,verified_status)
      VALUES($1,$2,true,'acme-razorpay','digital-goods','Acme',$3,'active'),($4,$5,true,'b-razorpay','digital-goods','B',$3,'active')`, [A, configA, address, B, configB]);
    const hook = async (account: string, active: boolean) => (await one(`INSERT INTO webhook_endpoints(account_id,url,secret,events,is_active)
      VALUES($1,'https://example.invalid/wp','test-only',ARRAY['whatsapp_pay.paid'],$2) RETURNING id`, [account, active])).id as string;
    hookActive = await hook(A, true);
    await hook(A, false);
    await hook(B, true);
    const product = (await one("INSERT INTO shop_products(account_id,name,status,content_reviewed_at) VALUES($1,'Ashwagandha','published',now()) RETURNING id", [A])).id;
    variant = (await one("INSERT INTO shop_variants(account_id,product_id,sku,price_minor) VALUES($1,$2,'ASH',$3) RETURNING id", [A, product, AMOUNT])).id;
    await owner.query('INSERT INTO inventory_levels(account_id,variant_id,on_hand) VALUES($1,$2,500)', [A, variant]);
    await owner.query(`INSERT INTO flows(id,account_id,user_id,name,status,trigger_type,trigger_config,entry_node_id)
      VALUES($1,$2,$3,'Pay','active','keyword',$4,'start')`, [flow, A, adminA, JSON.stringify({ keywords: [`paynow${seed}`] })]);
    await owner.query(`INSERT INTO flow_nodes(account_id,flow_id,node_key,node_type,config) VALUES
      ($1,$2,'start','start','{"next_node_key":"pay"}'),
      ($1,$2,'pay','payment_link','{"method":"pay_in_chat","amount":"499","currency":"INR","message":"Pay here","paid_next":"paid","expired_next":"late","failed_next":"sorry"}'),
      ($1,$2,'paid','end','{}'),($1,$2,'late','end','{}'),($1,$2,'sorry','end','{}')`, [A, flow]);
  });

  beforeEach(() => {
    vi.stubEnv('WHATSAPP_PAY_ENABLED', 'true');
    for (const fn of [h.sendOrder, h.sendStatus, h.sendText, h.lookup, h.fetchPayment, h.createLink, h.createRefund]) fn.mockReset();
    h.sendOrder.mockImplementation(async () => ({ messageId: `wamid.wp.${seed}.${++n}` }));
    h.sendStatus.mockImplementation(async () => ({ messageId: `wamid.st.${seed}.${++n}` }));
    h.sendText.mockImplementation(async () => ({ messageId: `wamid.tx.${seed}.${++n}` }));
    h.lookup.mockImplementation(async (a: { referenceId: string }) => h.lookups.get(a.referenceId)
      ?? { referenceId: a.referenceId, status: 'pending', amountMinor: AMOUNT, currency: 'INR', transactions: [] });
    h.fetchPayment.mockImplementation(async (a: { id: string }) => h.payments.get(a.id));
    h.createLink.mockImplementation(async (a: { referenceId: string; amountMinor: number }) => ({ outcome: 'created', link: {
      id: `plink_${seed}${++n}`, shortUrl: `https://rzp.io/i/${n}`, status: 'created', amountMinor: a.amountMinor, amountPaidMinor: 0, currency: 'INR',
      referenceId: a.referenceId, expireBy: null, payments: [] } }));
  });
  afterEach(() => vi.unstubAllEnvs());

  afterAll(async () => {
    if (owner) {
      await owner.query('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[A, B]]);
      await owner.query('DELETE FROM outbound_intents WHERE account_id=ANY($1::uuid[])', [[A, B]]);
      await owner.query('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[A, B]]);
      await owner.query('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[adminA, agentA, limitedA, ownerB]]);
      await owner.end();
    }
    await disconnectDatabases();
  });

  const checkout = (id: string, attempt = 1) => scope(() => createCheckoutLinkJob(A, { orderId: id, attempt }));

  describe('asking', () => {
    it('stores what it is for, sends as the bot without pausing it, and calls Meta once per reference', async () => {
      const at = await conversation();
      const id = await order(at);
      const input = { referenceId: checkoutPayInChatReference(id, 1), orderId: id };
      expect((await ask(at, input)).kind).toBe('sent');
      expect((await ask(at, input)).kind).toBe('sent');
      expect(h.sendOrder).toHaveBeenCalledTimes(1);
      expect(await requestOf(input.referenceId)).toMatchObject({ account_id: A, order_id: id, appointment_id: null, flow_run_id: null, created_by: null, status: 'sent' });
      expect(await one("SELECT sender_type,sender_id FROM messages WHERE conversation_id=$1 AND sender_type<>'customer'", [at.conv])).toEqual({ sender_type: 'bot', sender_id: null });
      expect((await one('SELECT bot_paused FROM conversations WHERE id=$1', [at.conv])).bot_paused).not.toBe(true);
    });

    it("refuses another workspace's or another contact's order, and writes nothing", async () => {
      const at = await conversation();
      const others = [await order(await conversation()), await order(await conversation(B), { account: B })];
      for (const orderId of others) {
        const referenceId = checkoutPayInChatReference(orderId, 1);
        expect((await ask(at, { referenceId, orderId })).kind).toBe('use_link');
        expect(await requestOf(referenceId)).toBeUndefined();
      }
      expect((await ask(at, { referenceId: appointmentPayInChatReference(others[0], 1), appointmentId: others[0] })).kind).toBe('use_link');
      expect(h.sendOrder).not.toHaveBeenCalled();
    });

    it('an unclear send is stored, never repeated and never replaced by a link', async () => {
      const id = await order(await conversation());
      h.sendOrder.mockRejectedValueOnce(new Error('socket hang up'));
      await checkout(id);
      await checkout(id);
      expect(h.sendOrder).toHaveBeenCalledTimes(1);
      expect(h.createLink).not.toHaveBeenCalled();
      const row = await requestOf(checkoutPayInChatReference(id, 1));
      expect(row.status).toBe('unknown');

      // It holds the order until its expiry has passed and Meta shows no payment, then a link can be made.
      const check = () => scope(() => handleWaPayEventJob(A, { referenceId: row.reference_id, hint: 'other' }));
      await check();
      expect((await requestOf(row.reference_id)).status).toBe('unknown');
      await owner.query("UPDATE whatsapp_pay_requests SET expires_at=now() - interval '2 hours' WHERE id=$1", [row.id]);
      await check();
      expect((await requestOf(row.reference_id)).status).toBe('expired');
      const link = await createPaymentLinkRecord({ accountId: A, actor: { kind: 'bot' }, amountMinor: AMOUNT, currency: 'INR', contactId: row.contact_id,
        conversationId: row.conversation_id, orderId: id, referenceId: `t_${randomUUID().replace(/-/g, '')}` });
      expect(link.outcome).toBe('created');
    });

    it('an unclear request Meta knows nothing of also expires, and its flow takes the expired exit', async () => {
      h.sendOrder.mockRejectedValueOnce(new Error('socket hang up'));
      const f = await startFlow();
      expect(f.request.status).toBe('unknown');
      await owner.query("UPDATE whatsapp_pay_requests SET expires_at=now() - interval '2 hours' WHERE id=$1", [f.request.id]);
      h.lookup.mockResolvedValue(null);
      await scope(() => handleWaPayEventJob(A, { referenceId: f.request.reference_id, hint: 'other' }));
      expect((await requestOf(f.request.reference_id)).status).toBe('expired');
      expect(await runRow(f.run)).toEqual({ status: 'completed', current_node_key: 'late' });
    });

    it('the sweep closes an old unclear request once its long expiry passes; an agent\'s own stays for review', async () => {
      h.sendOrder.mockRejectedValue(new Error('socket hang up'));
      const f = await startFlow();
      const byHand = (await createWhatsAppPayRequest({ accountId: A, userId: agentA, role: 'agent', conversationId: (await conversation()).conv,
        clientRequestId: randomUUID(), amountMinor: AMOUNT, message: 'Please pay', manual: true, expireBy: new Date(Date.now() + 7_200_000) })).request.id;
      await owner.query(`UPDATE whatsapp_pay_requests SET created_at=now() - interval '10 days', expires_at=now() - interval '1 hour' WHERE id=ANY($1::uuid[])`,
        [[f.request.id, byHand]]);
      h.lookup.mockResolvedValue(null);
      for (let i = 0; i < 5 && (await requestOf(f.request.reference_id)).status === 'unknown'; i++) {
        await scope(() => runReconcileSweep(A));
        await owner.query('UPDATE whatsapp_pay_requests SET reconcile_checked_at=NULL WHERE id=$1', [f.request.id]);
      }
      expect((await requestOf(f.request.reference_id)).status).toBe('expired');
      expect((await runRow(f.run)).current_node_key).toBe('late');
      await recheckPayRequest(A, byHand);
      expect((await one('SELECT status FROM whatsapp_pay_requests WHERE id=$1', [byHand])).status).toBe('unknown');
    });

    it('the app role still cannot update a request', async () => {
      const referenceId = checkoutPayInChatReference(randomUUID(), 1);
      await ask(await conversation(), { referenceId });
      await expect(withTenant(asAdminA, (tx) => tx.$executeRaw`UPDATE whatsapp_pay_requests SET status='paid' WHERE reference_id=${referenceId}`)).rejects.toThrow();
    });
  });

  describe('one open payment per order', () => {
    const link = (id: string, at: { conv: string; contact: string }) => createPaymentLinkRecord({ accountId: A, actor: { kind: 'bot' }, amountMinor: AMOUNT, currency: 'INR',
      contactId: at.contact, conversationId: at.conv, orderId: id, referenceId: `t_${randomUUID().replace(/-/g, '')}` });

    it('a live link blocks a request, and a live request blocks a link until it expires', async () => {
      const a = await conversation(), b = await conversation();
      const linked = await order(a), asked = await order(b);
      await link(linked, a);
      expect(await ask(a, { referenceId: checkoutPayInChatReference(linked, 1), orderId: linked })).toEqual({ kind: 'use_link', reason: 'instrument_exists' });

      const referenceId = checkoutPayInChatReference(asked, 1);
      expect((await ask(b, { referenceId, orderId: asked })).kind).toBe('sent');
      await expect(link(asked, b)).rejects.toMatchObject({ code: 'link_exists' });
      await owner.query("UPDATE whatsapp_pay_requests SET status='expired' WHERE reference_id=$1", [referenceId]);
      expect((await link(asked, b)).outcome).toBe('created');
    });

    it('a link and a request made at once: exactly one wins', async () => {
      for (let i = 0; i < 4; i++) {
        const at = await conversation();
        const id = await order(at);
        const results = await Promise.all([
          link(id, at).then(() => 'won', (e) => { if (e instanceof PaymentLinkError && e.code === 'link_exists') return 'lost'; throw e; }),
          ask(at, { referenceId: checkoutPayInChatReference(id, 1), orderId: id }).then((x) => (x.kind === 'sent' ? 'won' : 'lost')),
        ]);
        expect(results.sort()).toEqual(['lost', 'won']);
      }
    });
  });

  it('lists and shows requests only to members who may see their conversation', async () => {
    const referenceId = checkoutPayInChatReference(randomUUID(), 1);
    await ask(await conversation(), { referenceId });
    await ask(await conversation());
    const { id } = await requestOf(referenceId);
    const newest = await withTenant(asAgentA, (tx) => listPayRequests(tx, A, { limit: 1 }));
    expect(newest.requests).toHaveLength(1);
    const next = await withTenant(asAgentA, (tx) => listPayRequests(tx, A, { before: newest.nextBefore!, limit: 100 }));
    expect(next.requests[0].id).toBe(id);
    // Rows of one instant are paged by id: none is skipped.
    await owner.query("UPDATE whatsapp_pay_requests SET created_at=(SELECT created_at FROM whatsapp_pay_requests WHERE id=$2) WHERE account_id=$1", [A, id]);
    const seen: string[] = [];
    for (let before: string | undefined; ;) {
      const page = await withTenant(asAgentA, (tx) => listPayRequests(tx, A, { before, limit: 1 }));
      seen.push(...page.requests.map((r) => r.id));
      if (!page.nextBefore) break;
      before = page.nextBefore;
    }
    expect(new Set(seen).size).toBe(await count('whatsapp_pay_requests WHERE account_id=$1', [A]));
    expect((await withTenant(asAgentA, (tx) => listPayRequests(tx, A, { status: 'paid' }))).requests.map((r) => r.id)).not.toContain(id);
    expect((await withTenant(asLimitedA, (tx) => listPayRequests(tx, A))).requests).toEqual([]);
    expect((await withTenant(asB, (tx) => listPayRequests(tx, B))).requests).toEqual([]);
    // Even asking for A's rows from B's session finds none.
    expect((await withTenant(asB, (tx) => listPayRequests(tx, A))).requests).toEqual([]);
    expect(await withTenant(asB, (tx) => getPayRequestView(tx, B, id))).toBeNull();
  });

  describe('a waiting flow run', () => {
    it('takes the paid exit once under duplicate and late deliveries', async () => {
      const f = await startFlow();
      expect(f.request).toMatchObject({ status: 'sent', node_key: 'pay' });
      expect(h.createLink).not.toHaveBeenCalled();
      captured(f.request.reference_id);
      await Promise.all([paid(f.request.reference_id), paid(f.request.reference_id)]);
      await scope(() => handleWaPayEventJob(A, { referenceId: f.request.reference_id, hint: 'other' }));
      expect(await runRow(f.run)).toEqual({ status: 'completed', current_node_key: 'paid' });
      expect(await count("flow_run_events WHERE flow_run_id=$1 AND event_type='payment_received'", [f.run])).toBe(1);
      expect(await count('customer_payments WHERE whatsapp_pay_request_id=$1', [f.request.id])).toBe(1);
    });

    it('takes the expired exit when an agent cancels or the request expires', async () => {
      const cancelled = await startFlow();
      // From an API route: no job scope.
      expect(await cancelPayRequest(A, agentA, cancelled.request.id)).toMatchObject({ cancelled: true });
      expect(await runRow(cancelled.run)).toEqual({ status: 'completed', current_node_key: 'late' });
      // Queued with the cancel itself, for a process that stops before resuming the flow.
      expect(await count("jobs WHERE type='payments.whatsapp_pay_event' AND dedupe_key=$1", [`wapay-resume:${cancelled.request.id}:cancelled`])).toBe(1);
      const expired = await startFlow();
      await owner.query("UPDATE whatsapp_pay_requests SET expires_at=now() - interval '2 hours' WHERE id=$1", [expired.request.id]);
      await scope(() => handleWaPayEventJob(A, { referenceId: expired.request.reference_id, hint: 'other' }));
      expect((await requestOf(expired.request.reference_id)).status).toBe('expired');
      expect(await runRow(expired.run)).toEqual({ status: 'completed', current_node_key: 'late' });
    });

    it('takes the failed exit when the payment needs a person', async () => {
      const f = await startFlow();
      captured(f.request.reference_id, AMOUNT + 100);
      await paid(f.request.reference_id);
      expect(await runRow(f.run)).toEqual({ status: 'completed', current_node_key: 'sorry' });
    });

    it('gets the link when Meta refuses the request, and keeps waiting', async () => {
      h.sendOrder.mockRejectedValueOnce(new MetaApiError('bad', { httpStatus: 400, code: 131009 }));
      const f = await startFlow();
      expect(f.request.status).toBe('rejected');
      expect(await count("payment_links WHERE flow_run_id=$1 AND status='created'", [f.run])).toBe(1);
      expect(await runRow(f.run)).toEqual({ status: 'active', current_node_key: 'pay' });
    });
  });

  describe('a shop order from a WhatsApp cart', () => {
    const view = (id: string) => worker((tx) => loadOrderView(tx, A, id));

    it('is asked for in the chat with its lines, credited once, and announced once by id and amount only', async () => {
      const id = await order(await conversation());
      await checkout(id);
      expect(h.createLink).not.toHaveBeenCalled();
      const row = await requestOf(checkoutPayInChatReference(id, 1));
      expect(row).toMatchObject({ status: 'sent', order_id: id, items: [expect.objectContaining({ name: 'Ashwagandha' })] });
      expect(await view(id)).toMatchObject({ paymentInChat: true, paymentPending: false, paymentUrl: null });

      captured(row.reference_id);
      await Promise.all([paid(row.reference_id), paid(row.reference_id)]);
      expect(await one('SELECT status,amount_paid_minor::int AS paid FROM orders WHERE id=$1', [id])).toEqual({ status: 'paid', paid: AMOUNT });
      expect(await view(id)).toMatchObject({ paymentInChat: false, paymentPending: false });
      const deliveries = (await owner.query("SELECT tenant_id,payload FROM jobs WHERE type='webhook.delivery' AND dedupe_key LIKE $1",
        [`outbound-webhook:whatsapp_pay.paid:${row.id}:%`])).rows;
      expect(deliveries).toHaveLength(1);
      expect(deliveries[0].tenant_id).toBe(A);
      // The API sample shows the same fields (v1.2-e).
      expect(Object.keys(JSON.parse(deliveries[0].payload.payload).data).sort()).toEqual(Object.keys(WEBHOOK_SAMPLE_DATA['whatsapp_pay.paid']).sort());
      const text = JSON.stringify(deliveries[0].payload);
      expect(text).toContain(hookActive);
      expect(text).toContain(id);
      expect(text).not.toMatch(/Payer|Ashwagandha|\+91|Please|Thanks/);
    });

    /** The delayed second run queued for an order asked for in the chat. */
    const replacement = async (id: string) => {
      const rows = (await owner.query("SELECT payload,run_at FROM jobs WHERE tenant_id=$1 AND dedupe_key=$2", [A, `colink-chat:${id}:1`])).rows;
      expect(rows).toHaveLength(1);
      expect(rows[0].payload).toEqual({ orderId: id, attempt: 1, replacesPayInChat: true });
      expect(rows[0].run_at.getTime()).toBeGreaterThan(Date.now() + 2 * 60_000);
      return () => scope(() => createCheckoutLinkJob(A, rows[0].payload));
    };
    const links = (id: string) => count("payment_links WHERE order_id=$1 AND status='created'", [id]);

    it('an unpaid request is cancelled after a while and the link sent to the chat instead, once', async () => {
      const id = await order(await conversation());
      await checkout(id);
      const run = await replacement(id);
      h.sendStatus.mockImplementationOnce(async () => { expect(await links(id)).toBe(0); return { messageId: `wamid.st.${seed}.${++n}` }; });
      await run();
      expect((await requestOf(checkoutPayInChatReference(id, 1))).status).toBe('cancelled');
      expect(await links(id)).toBe(1);
      expect((await view(id))?.paymentUrl).toMatch(/^https:\/\/rzp\.io/);
      await run();
      expect(h.sendStatus).toHaveBeenCalledTimes(1);
      expect(h.createLink).toHaveBeenCalledTimes(1);
      expect(h.sendText).toHaveBeenCalledTimes(1);
      expect(h.sendText.mock.calls[0][0].text).toContain('https://rzp.io/i/');
    });

    it('an unclear request shows as being prepared, then is cancelled and replaced the same way', async () => {
      const id = await order(await conversation());
      h.sendOrder.mockRejectedValueOnce(new Error('socket hang up'));
      await checkout(id);
      expect(await view(id)).toMatchObject({ paymentInChat: false, paymentPending: true });
      h.lookup.mockResolvedValue(null);
      await (await replacement(id))();
      expect((await requestOf(checkoutPayInChatReference(id, 1))).status).toBe('cancelled');
      expect(await links(id)).toBe(1);
    });

    it('makes no link while the request may still be paid, or once it or the order is settled', async () => {
      const asked = async () => {
        const id = await order(await conversation());
        await checkout(id);
        return { id, reference: checkoutPayInChatReference(id, 1), run: await replacement(id) };
      };
      const busy = await asked();
      h.lookups.set(busy.reference, { referenceId: busy.reference, status: 'pending', amountMinor: AMOUNT, currency: 'INR',
        transactions: [{ orderId: 'order_x', paymentId: null, status: 'pending', method: 'upi' }] });
      await expect(busy.run()).rejects.toMatchObject({ code: 'payment_in_progress' });

      const refused = await asked();
      h.sendStatus.mockRejectedValueOnce(new MetaApiError('bad', { httpStatus: 400, code: 131009 }));
      await refused.run();
      const unclear = await asked();
      h.sendStatus.mockRejectedValueOnce(new Error('socket hang up'));
      await unclear.run();
      await unclear.run();

      const paidNow = await asked();
      captured(paidNow.reference);
      await paidNow.run();
      expect((await requestOf(paidNow.reference)).status).toBe('paid');
      const closed = await asked();
      await owner.query("UPDATE orders SET status='cancelled' WHERE id=$1", [closed.id]);
      h.sendStatus.mockClear();
      await closed.run();
      expect(h.sendStatus).not.toHaveBeenCalled();
      expect(h.createLink).not.toHaveBeenCalled();
      expect(h.sendText).not.toHaveBeenCalled();
    });

    it('uses the link on a later attempt and for a storefront order', async () => {
      await checkout(await order(await conversation(), { attempt: 2 }), 2);
      await checkout(await order(await conversation(), { source: 'storefront' }));
      expect(h.sendOrder).not.toHaveBeenCalled();
      expect(h.createLink).toHaveBeenCalledTimes(2);
    });

    it('its refund goes through Razorpay, never Meta', async () => {
      const id = await order(await conversation());
      await checkout(id);
      const { reference_id, id: requestId } = await requestOf(checkoutPayInChatReference(id, 1));
      const providerPaymentId = captured(reference_id);
      await paid(reference_id);
      const payment = await one('SELECT id,payment_link_id FROM customer_payments WHERE whatsapp_pay_request_id=$1', [requestId]);
      expect(payment.payment_link_id).toBeNull();
      h.sendOrder.mockClear();
      h.createRefund.mockImplementation(async (a: { paymentId: string; amountMinor: number }) => ({ outcome: 'created', refund: {
        id: `rfnd_S${seed}${++n}`, paymentId: a.paymentId, amountMinor: a.amountMinor, currency: 'INR', status: 'processed', createdAt: null } }));
      const { refundId } = await requestRefund(asAdminA, { paymentId: payment.id, amountMinor: AMOUNT, reason: 'customer_request', restock: false });
      const job = await one("SELECT payload FROM jobs WHERE tenant_id=$1 AND type='payments.refund' ORDER BY created_at DESC LIMIT 1", [A]);
      await scope(() => handleRefundJob(A, job.payload));
      expect(h.createRefund).toHaveBeenCalledTimes(1);
      expect(h.createRefund.mock.calls[0][0]).toMatchObject({ paymentId: providerPaymentId, amountMinor: AMOUNT });
      expect(await one('SELECT status FROM customer_refunds WHERE id=$1', [refundId])).toEqual({ status: 'processed' });
      expect(await one('SELECT amount_refunded_minor::int AS refunded,refund_state FROM orders WHERE id=$1', [id])).toEqual({ refunded: AMOUNT, refund_state: 'full' });
      expect(h.sendOrder).not.toHaveBeenCalled();
      expect(h.sendStatus).not.toHaveBeenCalled();
    });

    it('a closed order cancels its request once; a paid one settles instead; one being paid is retried', async () => {
      const closed = async () => {
        const id = await order(await conversation());
        await checkout(id);
        const row = await requestOf(checkoutPayInChatReference(id, 1));
        await owner.query("UPDATE orders SET reservation_expires_at=now() - interval '2 minutes' WHERE id=$1", [id]);
        await scope(() => expireReservation(A, { orderId: id, attempt: 1 }));
        expect((await one('SELECT status FROM orders WHERE id=$1', [id])).status).toBe('expired');
        const jobs = (await owner.query("SELECT payload FROM jobs WHERE tenant_id=$1 AND type='payments.whatsapp_pay_cancel' AND payload->>'requestId'=$2", [A, row.id])).rows;
        expect(jobs).toEqual([{ payload: { requestId: row.id } }]);
        return { reference: row.reference_id as string, cancel: () => scope(() => handlePayCancelJob(A, jobs[0].payload)) };
      };
      const open = await closed();
      await open.cancel();
      await open.cancel();
      expect(h.sendStatus).toHaveBeenCalledTimes(1);
      expect(h.sendStatus.mock.calls[0][0]).toMatchObject({ status: 'canceled', referenceId: open.reference });
      expect((await requestOf(open.reference)).status).toBe('cancelled');

      h.sendStatus.mockClear();
      const late = await closed();
      captured(late.reference);
      await late.cancel();
      expect(h.sendStatus).not.toHaveBeenCalled();
      expect((await requestOf(late.reference)).status).toBe('paid');

      const busy = await closed();
      h.lookups.set(busy.reference, { referenceId: busy.reference, status: 'pending', amountMinor: AMOUNT, currency: 'INR',
        transactions: [{ orderId: 'order_x', paymentId: null, status: 'pending', method: 'upi' }] });
      await expect(busy.cancel()).rejects.toMatchObject({ code: 'payment_in_progress' });

      // An unclear cancel is recorded and never sent again.
      h.lookups.delete(busy.reference);
      h.sendStatus.mockRejectedValueOnce(new Error('socket hang up'));
      await busy.cancel();
      await busy.cancel();
      expect(h.sendStatus).toHaveBeenCalledTimes(1);
      await expect(handlePayCancelJob(A, { requestId: 'x' })).rejects.toThrow(/contract/);
    });
  });

  it('with the switch off, a flow and a checkout send the link as before and write no request; what was sent still settles', async () => {
    const before = await startFlow();
    vi.stubEnv('WHATSAPP_PAY_ENABLED', '');
    h.sendOrder.mockClear();
    const total = await count('whatsapp_pay_requests WHERE account_id=$1', [A]);
    const f = await startFlow();
    const id = await order(await conversation());
    await checkout(id);
    expect(h.sendOrder).not.toHaveBeenCalled();
    expect(await count('whatsapp_pay_requests WHERE account_id=$1', [A])).toBe(total);
    expect(await count("payment_links WHERE status='created' AND (flow_run_id=$1 OR order_id=$2)", [f.run, id])).toBe(2);

    captured(before.request.reference_id);
    await paid(before.request.reference_id);
    expect(await runRow(before.run)).toEqual({ status: 'completed', current_node_key: 'paid' });
    expect(await count("jobs WHERE type='webhook.delivery' AND dedupe_key LIKE $1", [`outbound-webhook:whatsapp_pay.paid:${before.request.id}:%`])).toBe(1);
  });

  it('an agent can still ask by hand', async () => {
    const { request } = await createWhatsAppPayRequest({ accountId: A, userId: agentA, role: 'agent', conversationId: (await conversation()).conv,
      clientRequestId: randomUUID(), amountMinor: AMOUNT, message: 'Please pay', manual: true });
    expect(request).toMatchObject({ status: 'sent', origin: 'agent' });
  });
});
