import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// ie-f on PostgreSQL: the pay-now offer of a cash-on-delivery order, from checkout to the settled discount. Razorpay and the WhatsApp
// senders are the only fakes; orders, offers, links, intents, jobs, RLS, settlement, refunds and courier booking are real.
const h = vi.hoisted(() => {
  let n = 0;
  type Link = { id: string; shortUrl: string; status: string; amountMinor: number; amountPaidMinor: number; currency: string; referenceId: string; expireBy: null;
    payments: { paymentId: string; amountMinor: number; status: string }[] };
  type Payment = { id: string; amountMinor: number; currency: string; status: string; captured: boolean; method: string; amountRefundedMinor: number; createdAt: number };
  const links = new Map<string, Link>();
  const payments = new Map<string, Payment>();
  return {
    links, payments, next: () => ++n, auditFails: false, text: vi.fn(), template: vi.fn(), create: vi.fn(),
    make: async (args: { referenceId: string; amountMinor: number; currency: string }) => {
      const id = `plink_C${++n}x${Date.now() % 100000}`;
      const link: Link = { id, shortUrl: `https://rzp.io/l/c${n}`, status: 'created', amountMinor: args.amountMinor, amountPaidMinor: 0, currency: args.currency,
        referenceId: args.referenceId, expireBy: null, payments: [] };
      links.set(id, link);
      return { outcome: 'created' as const, link };
    },
    fetch: async (args: { id: string }) => links.get(args.id)!,
    cancel: async (args: { id: string }) => Object.assign(links.get(args.id)!, { status: 'cancelled' }),
    fetchPayment: async (args: { id: string }) => payments.get(args.id)!,
    createRefund: async (args: { paymentId: string; amountMinor: number; refundId: string }) => ({ outcome: 'created', refund: {
      id: `rfnd_C${++n}x${Date.now() % 100000}`, paymentId: args.paymentId, amountMinor: args.amountMinor, currency: 'INR', status: 'processed', bodhinoxRefundId: args.refundId } }),
  };
});
vi.mock('@/lib/payments/razorpay', async (orig) => ({
  ...(await orig<typeof import('./razorpay')>()),
  createPaymentLink: h.create, fetchPaymentLink: h.fetch, fetchPaymentLinkByReference: async () => null, cancelPaymentLink: h.cancel,
  fetchPayment: h.fetchPayment, createRefund: h.createRefund,
}));
vi.mock('@/lib/automations/meta-send', () => ({ engineSendText: h.text, engineSendTemplate: h.template, engineSendInteractive: vi.fn(async () => ({ whatsapp_message_id: 'w' })) }));

vi.mock('@/lib/api/v1/contacts', async (orig) => {
  const real = await orig<typeof import('@/lib/api/v1/contacts')>();
  return { ...real, resolveAuditUserId: async (...args: Parameters<typeof real.resolveAuditUserId>) => {
    if (h.auditFails) throw new Error('database away');
    return real.resolveAuditUserId(...args);
  } };
});

import { handleCodConfirmReply } from '@/lib/commerce/cart-followup-jobs';
import { placeOrder } from '@/lib/commerce/checkout';
import { codPrepaidOfferIntentKey, handleCodPrepaidOfferJob } from '@/lib/commerce/cod-prepaid-offer';
import { recordDelivery, recordDispatch } from '@/lib/commerce/order-lifecycle';
import { editOrder, getOrderEditState, previewOrderEdit } from '@/lib/commerce/order-edits';
import { amountDue } from '@/lib/commerce/order-state';
import { getOrder } from '@/lib/commerce/orders';
import { issueSessionTx, loadSession, quoteSessionTx, setAddressTx, setPaymentMethodTx, updateCartTx } from '@/lib/commerce/storefront';
import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { WorkspaceSuspendedError } from '@/lib/billing/suspension';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { requestShipment } from '@/lib/fulfilment/shipments';
import { withJobScope } from '@/lib/jobs/scope';
import { NotDispatchedError } from '@/lib/jobs/dispatch';
import { listNeedsReview, resolveNeedsReview } from '@/lib/needs-review/review';
import { BotRepliesPausedError } from '@/lib/whatsapp/bot-pause-error';
import { MetaApiError } from '@/lib/whatsapp/meta-api';
import { codPrepaidReference } from './cod-prepaid-rules';
import { cancelPaymentLinkRecord, createPaymentLinkRecord, handleCancelLinkJob } from './links';
import { savePaymentProvider } from './providers';
import { handleRefundJob, requestRefund } from './refunds';
import { verifyAndSettle } from './settle';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;
process.env.APP_URL ??= 'https://app.example.test';
process.env.ENCRYPTION_KEY ??= 'a'.repeat(64);

const A = randomUUID(), B = randomUUID(), admin = randomUUID(), agent = randomUUID();
const asAdmin = { accountId: A, userId: admin, role: 'admin' as const };
const asAgent = { accountId: A, userId: agent, role: 'agent' as const };
const asB = { accountId: B, userId: admin, role: 'owner' as const };
const product = randomUUID(), variant = randomUUID(), number = randomUUID();
const seed = String(Date.now()).slice(-7);
const meta = { jobId: randomUUID(), attempts: 1, maxAttempts: 5 };
const LAST = { ...meta, attempts: 5 };
const DIMS = { length_cm: 20, breadth_cm: 15, height_cm: 10, weight_grams: 750 };
const ADDRESS = { name: 'Test buyer', phone: '+919876543210', line1: '1 MG Road', city: 'Bengaluru', state: 'Karnataka', state_code: '29', postal_code: '560001', country: 'IN' };
// Tomorrow in India: 22:00, inside the default quiet hours, and the 09:00 after it.
const NIGHT = new Date(`${new Date(Date.now() + 86_400_000).toISOString().slice(0, 10)}T16:30:00.000Z`);
const OPEN = new Date(NIGHT.getTime() + 11 * 3_600_000);
let db: pg.Client;
let phones = 0;

const q = async (sql: string, values: unknown[] = []) => (await db.query(sql, values)).rows;
const worker = <T,>(fn: (tx: TenantTransaction) => Promise<T>, accountId = A) => withTenant({ accountId, role: 'owner' }, fn, getWorkerPrisma());
const run = (orderId: string, m = meta, now?: Date) => withJobScope({ accountId: A, role: 'owner' }, () => handleCodPrepaidOfferJob(A, { orderId }, m, now));
const settings = (sql: string) => q(`UPDATE payment_nudge_settings SET ${sql} WHERE account_id=$1`, [A]);
const setStore = (sql: string) => q(`UPDATE commerce_settings SET ${sql} WHERE account_id=$1`, [A]);
const offerOf = async (orderId: string) => (await q(`SELECT status, reason, order_due_minor::int AS due, discount_minor::int AS discount, amount_minor::int AS amount,
  percent_bps, settled_at, payment_id::text AS payment_id, payment_link_id::text AS link_id FROM cod_prepaid_offers WHERE order_id=$1`, [orderId]))[0];
const linksOf = (orderId: string) => q('SELECT id::text AS id, status, provider_link_id FROM payment_links WHERE order_id=$1', [orderId]);
const jobsOf = (type: string, orderId: string) => q("SELECT id::text AS id, payload, dedupe_key, run_at FROM jobs WHERE type=$1 AND payload->>'orderId'=$2", [type, orderId]);
const cancelJobs = (linkId: string) => q("SELECT payload, run_at FROM jobs WHERE type='payments.cancel_link' AND payload->>'linkId'=$1", [linkId]);
const orderRow = async (id: string) => (await q('SELECT status, payment_method, paid_at, amount_paid_minor::int AS paid, total_minor::int AS total, refund_state FROM orders WHERE id=$1', [id]))[0];
const exceptions = async (id: string) => (await q('SELECT kind FROM payment_exceptions WHERE order_id=$1 ORDER BY created_at', [id])).map((r) => r.kind);
const intents = (orderId: string) => q('SELECT status FROM outbound_intents WHERE idempotency_key LIKE $1', [`%${codPrepaidOfferIntentKey(orderId)}%`]);

type Person = { id: string; conversation: string };
async function person(wrote: Date | null = new Date(Date.now() - 60_000)): Promise<Person> {
  const id = (await q("INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,'Asha',$3) RETURNING id::text AS id", [A, admin, `+9198${seed}${phones++}`]))[0].id;
  const conversation = (await q('INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id) VALUES($1,$2,$3,$4) RETURNING id::text AS id', [A, admin, id, number]))[0].id;
  if (wrote) await q("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,created_at) VALUES($1,$2,'customer','text','hi',$3)", [A, conversation, wrote]);
  return { id, conversation };
}

/** A confirmed cash-on-delivery order of 1,000.00 INR, straight into the table. */
async function codOrder(over: Record<string, unknown> = {}, who?: Person): Promise<string> {
  const buyer = who ?? await person();
  const row: Record<string, unknown> = { id: randomUUID(), account_id: A, source: 'storefront', contact_id: buyer.id, conversation_id: buyer.conversation, currency: 'INR',
    subtotal_minor: 100_000, shipping_minor: 0, tax_minor: 0, tax_inclusive: true, total_minor: 100_000, status: 'confirmed', priced_at: new Date(), payment_method: 'cod',
    delivery_method: 'ship', shipping_address: JSON.stringify(ADDRESS), ...over };
  const keys = Object.keys(row);
  await q(`INSERT INTO orders(${keys.join(',')}) VALUES(${keys.map((_, i) => `$${i + 1}`).join(',')})`, Object.values(row));
  await q(`INSERT INTO order_items(account_id,order_id,name,sku,quantity,unit_price_minor,currency,tax_rate_bps) VALUES($1,$2,'Triphala','TRI',1,100000,$3,1200)`,
    [A, row.id, row.currency]);
  return row.id as string;
}

/** A cash-on-delivery order placed through the shop checkout (549.00 INR with shipping). */
async function checkoutOrder(buyer: Person): Promise<string> {
  const sessionId = randomUUID();
  await worker((tx) => issueSessionTx(tx, A, { sessionId, contactId: buyer.id, conversationId: null, whatsappConfigId: null, purpose: 'shop', source: 'shop', orderId: null, ttlHours: 24, createdBy: null }));
  await worker((tx) => updateCartTx(tx, A, sessionId, { expectedVersion: 1, lines: [{ variantId: variant, qty: 1 }] }));
  await worker((tx) => setAddressTx(tx, A, sessionId, { expectedVersion: 2, address: ADDRESS }));
  await worker((tx) => setPaymentMethodTx(tx, A, sessionId, { expectedVersion: 3, paymentMethod: 'cod' }));
  const quote = await worker(async (tx) => (await quoteSessionTx(tx, A, (await loadSession(tx, A, sessionId))!)).result);
  if (!quote.ok) throw new Error(`quote refused: ${quote.code}`);
  return (await placeOrder(A, sessionId, { expectedVersion: 4, expectedTotalMinor: quote.quote.totalMinor, clientRequestId: randomUUID() })).orderId;
}

/** Razorpay records a captured payment against the order's link; returns our link id. */
async function pays(orderId: string, over: { amount?: number; currency?: string } = {}): Promise<string> {
  const [row] = await linksOf(orderId);
  const link = h.links.get(row.provider_link_id)!;
  const id = `pay_C${h.next()}x${Date.now() % 100000}`;
  const amount = over.amount ?? link.amountMinor;
  h.payments.set(id, { id, amountMinor: amount, currency: over.currency ?? link.currency, status: 'captured', captured: true, method: 'upi', amountRefundedMinor: 0, createdAt: Math.floor(Date.now() / 1000) });
  link.payments.push({ paymentId: id, amountMinor: amount, status: 'captured' });
  Object.assign(link, { status: 'paid', amountPaidMinor: amount });
  return row.id;
}
async function courier(orderId: string, state = 'created') {
  await q("INSERT INTO courier_connections(account_id,provider,api_email,pickup_location) SELECT $1,'shiprocket','api@example.invalid','Primary' WHERE NOT EXISTS (SELECT 1 FROM courier_connections WHERE account_id=$1)", [A]);
  await q(`INSERT INTO order_shipments(account_id,order_id,connection_id,reference,create_state,length_cm,breadth_cm,height_cm,weight_grams)
    SELECT $1,$2,id,$3,$4,10,10,10,500 FROM courier_connections WHERE account_id=$1 LIMIT 1`, [A, orderId, `bx${randomUUID().replaceAll('-', '').slice(0, 12)}`, state]);
}

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('pay now instead of cash on delivery (ie-f) on PostgreSQL', { timeout: 180_000 }, () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await db.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const role = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (role[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'ie-f', 'test-only-hash' FROM unnest($1::uuid[]) x", [[admin, agent]]);
    await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'ie-f A',$3),($2,'ie-f B',$3)", [A, B, admin]);
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$3,'admin'),($1,$4,'agent'),($2,$3,'owner')", [A, B, admin, agent]);
    await q("INSERT INTO whatsapp_config(id,account_id,user_id,phone_number_id,access_token,status,is_default) VALUES($1,$2,$3,$4,'test-token','connected',true)", [number, A, admin, `pn-${A}`]);
    await q(`INSERT INTO commerce_settings(account_id,currency,prices_include_tax,default_tax_rate_bps,checkout_enabled,reservation_minutes,cod_enabled,cod_fee_minor,cod_confirm_enabled)
      VALUES($1,'INR',true,1800,true,15,true,0,false)`, [A]);
    await q("INSERT INTO shipping_rates(account_id,name,country,fee_minor) VALUES($1,'India','IN',5000)", [A]);
    await q("INSERT INTO shop_products(id,account_id,name,status,content_reviewed_at) VALUES($1,$2,'Tulsi drops','published',now())", [product, A]);
    await q("INSERT INTO shop_variants(id,account_id,product_id,sku,price_minor) VALUES($1,$2,$3,'TUL-60',49900)", [variant, A, product]);
    await q('INSERT INTO inventory_levels(account_id,variant_id,on_hand) VALUES($1,$2,1000)', [A, variant]);
    await q(`INSERT INTO message_templates(account_id,user_id,name,language,category,status,body_text)
      VALUES($1,$2,'pay_now','en','Marketing','APPROVED','Hi {{1}}, order {{2}}: save {{3}}, pay {{4}} at {{5}}')`, [A, admin]);
    await q('INSERT INTO payment_nudge_settings(account_id,cod_prepaid_enabled) VALUES($1,true)', [A]);
    await withTenant(asAdmin, (tx) => savePaymentProvider(tx, A, { keyId: 'rzp_test_CodKey000001', keySecret: 'test-only-secret', webhookSecret: 'test-only-hook' }));
  });
  beforeEach(async () => {
    vi.stubEnv('COD_TO_PREPAID_ENABLED', 'true');
    vi.stubEnv('SEND_GUARD_ENABLED', '');
    h.text.mockReset().mockResolvedValue({ whatsapp_message_id: 'wamid.text' });
    h.template.mockReset().mockResolvedValue({ whatsapp_message_id: 'wamid.template' });
    h.create.mockReset().mockImplementation(h.make);
    await settings('cod_prepaid_enabled=true, cod_prepaid_percent_bps=500, cod_prepaid_valid_hours=6, cod_prepaid_template_name=NULL, cod_prepaid_template_language=NULL');
    await setStore('cod_confirm_enabled=false');
  });
  afterEach(() => vi.unstubAllEnvs());
  afterAll(async () => {
    if (db) {
      await q('DELETE FROM outbound_intents WHERE account_id=ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[admin, agent]]);
      await db.end();
    }
    await disconnectDatabases();
  });

  it('offers after checkout, and the lower payment settles the whole order with the discount on record', async () => {
    const buyer = await person();
    const orderId = await checkoutOrder(buyer);
    expect(await jobsOf('commerce.cod_prepaid_offer', orderId)).toHaveLength(1);
    expect(await run(orderId)).toBe('sent');
    // 5 % of 549.00.
    expect(await offerOf(orderId)).toMatchObject({ status: 'sent', due: 54_900, discount: 2_745, amount: 52_155, settled_at: null });
    const [link] = await linksOf(orderId);
    expect(link.status).toBe('created');
    const sent = h.text.mock.calls[0][0];
    expect(sent).toMatchObject({ accountId: A, contactId: buyer.id, conversationId: buyer.conversation });
    expect(sent.serviceMessage ?? sent.orderNotice).toBeFalsy();
    for (const part of ['27.45', '521.55', '549', 'https://rzp.io/l/']) expect(sent.text).toContain(part);
    expect((await getOrder(asAgent, orderId)).prepaid_offer).toMatchObject({ status: 'sent', settled: false, link_status: 'created', link_id: link.id, amount_minor: 52_155 });

    await pays(orderId);
    expect(await verifyAndSettle(A, link.id)).toMatchObject([{ kind: 'settled' }]);
    expect(await orderRow(orderId)).toMatchObject({ status: 'paid', payment_method: 'cod', paid: 52_155, total: 54_900, paid_at: expect.any(Date) });
    const payments = await q('SELECT id::text AS id, settlement, amount_minor::int AS amount FROM customer_payments WHERE order_id=$1', [orderId]);
    expect(payments).toEqual([{ id: expect.any(String), settlement: 'settled', amount: 52_155 }]);
    expect(await offerOf(orderId)).toMatchObject({ settled_at: expect.any(Date), payment_id: payments[0].id });
    expect(await q("SELECT 1 FROM jobs WHERE type='commerce.issue_receipt' AND payload->>'paymentId'=$1", [payments[0].id])).toHaveLength(1);
    expect(await q("SELECT 1 FROM order_events WHERE order_id=$1 AND kind='cod_prepaid_paid'", [orderId])).toHaveLength(1);
    expect(await exceptions(orderId)).toEqual([]);
    const detail = (await getOrder(asAgent, orderId));
    expect([detail.prepaid_discount_minor, amountDue(detail)]).toEqual([2_745, 0]);

    // The total still holds the full price, so the order cannot be edited; without the offer the same edit is allowed.
    const edit = () => previewOrderEdit(asAdmin, orderId, { expectedVersion: 0, lines: [{ variantId: variant, qty: 2 }] }).then(() => 'ok', (e) => e.code);
    expect(await edit()).toBe('not_editable');
    await q('UPDATE cod_prepaid_offers SET settled_at=NULL WHERE order_id=$1', [orderId]);
    expect(await edit()).not.toBe('not_editable');
    await q('UPDATE cod_prepaid_offers SET settled_at=now() WHERE order_id=$1', [orderId]);

    // Reported again, the payment changes nothing.
    await verifyAndSettle(A, link.id);
    expect(await orderRow(orderId)).toMatchObject({ status: 'paid', paid: 52_155 });
    expect(await exceptions(orderId)).toEqual([]);
  });

  it('waits for the Yes when the store asks for a confirmation', async () => {
    await setStore('cod_confirm_enabled=true');
    const buyer = await person();
    const orderId = await checkoutOrder(buyer);
    expect(await jobsOf('commerce.cod_prepaid_offer', orderId)).toHaveLength(0);
    expect(await run(orderId)).not.toBe('sent');
    const tap = () => handleCodConfirmReply({ accountId: A, contactId: buyer.id, conversationId: buyer.conversation, replyId: `codc:${orderId}:yes` });
    await tap();
    await tap();
    expect(await jobsOf('commerce.cod_prepaid_offer', orderId)).toHaveLength(1);
    expect(await run(orderId)).toBe('sent');
  });

  it('does nothing at all with the switch off', async () => {
    vi.stubEnv('COD_TO_PREPAID_ENABLED', '');
    const placed = await checkoutOrder(await person());
    await setStore('cod_confirm_enabled=true');
    const buyer = await person();
    const asked = await checkoutOrder(buyer);
    await handleCodConfirmReply({ accountId: A, contactId: buyer.id, conversationId: buyer.conversation, replyId: `codc:${asked}:yes` });
    h.text.mockClear();
    for (const orderId of [placed, asked]) {
      expect(await jobsOf('commerce.cod_prepaid_offer', orderId)).toHaveLength(0);
      expect(await run(orderId)).toBe('disabled');
      expect([await offerOf(orderId), await linksOf(orderId)]).toEqual([undefined, []]);
    }
    expect(h.text).not.toHaveBeenCalled();
    await expect(createPaymentLinkRecord({ accountId: A, actor: { kind: 'bot' }, amountMinor: 52_155, currency: 'INR', orderId: placed, referenceId: codPrepaidReference(placed) }))
      .rejects.toMatchObject({ code: 'cash_on_delivery' });
  });

  it('honours an offer already made after the switch is turned off', async () => {
    const orderId = await codOrder();
    expect(await run(orderId)).toBe('sent');
    const link = await pays(orderId);
    vi.stubEnv('COD_TO_PREPAID_ENABLED', '');
    expect(await verifyAndSettle(A, link)).toMatchObject([{ kind: 'settled' }]);
    expect(await orderRow(orderId)).toMatchObject({ status: 'paid', paid: 95_000 });
  });

  it('offers once, at the discount of that moment, however often the job runs', async () => {
    const orderId = await codOrder();
    await Promise.allSettled([run(orderId), run(orderId)]);
    await settings('cod_prepaid_percent_bps=2000');
    await run(orderId).catch(() => undefined);
    expect(await run(orderId)).toBe('already_offered');
    expect(await offerOf(orderId)).toMatchObject({ percent_bps: 500, discount: 5_000, amount: 95_000 });
    expect(await linksOf(orderId)).toHaveLength(1);
    expect(await intents(orderId)).toHaveLength(1);
    expect(h.text).toHaveBeenCalledTimes(1);
    expect(h.create).toHaveBeenCalledTimes(1);
  });

  it('never credits a lower payment without the offer that proves it', async () => {
    const orderId = await codOrder();
    // The same reference and amount, but no offer row: no link is made.
    await expect(createPaymentLinkRecord({ accountId: A, actor: { kind: 'bot' }, amountMinor: 95_000, currency: 'INR', orderId, referenceId: codPrepaidReference(orderId) }))
      .rejects.toMatchObject({ code: 'cash_on_delivery' });
    // A link that got into the table another way is still not credited.
    expect(await run(orderId)).toBe('sent');
    await q('DELETE FROM cod_prepaid_offers WHERE order_id=$1', [orderId]);
    await verifyAndSettle(A, await pays(orderId));
    expect(await exceptions(orderId)).toEqual(['amount_mismatch']);
    expect(await orderRow(orderId)).toMatchObject({ status: 'confirmed', paid: 0, paid_at: null });
  });

  it.each([
    ['another amount', async () => undefined, { amount: 90_000 }, 'amount_mismatch'],
    ['another currency', async () => undefined, { currency: 'USD' }, 'currency_mismatch'],
    ['a cancelled order', (id: string) => q("UPDATE orders SET status='cancelled' WHERE id=$1", [id]), {}, 'payment_on_closed_order'],
    ['a courier already booked', (id: string) => courier(id), {}, 'amount_mismatch'],
    ['a courier booking whose result is unclear', (id: string) => courier(id, 'unknown'), {}, 'amount_mismatch'],
    ['an offer made for another amount due', (id: string) => q('UPDATE cod_prepaid_offers SET order_due_minor=order_due_minor+100, discount_minor=discount_minor+100 WHERE order_id=$1', [id]), {}, 'amount_mismatch'],
  ] as const)('opens an exception instead of crediting for %s', async (_name, change, paid, kind) => {
    const orderId = await codOrder();
    expect(await run(orderId)).toBe('sent');
    await change(orderId);
    await verifyAndSettle(A, await pays(orderId, paid));
    expect(await exceptions(orderId)).toEqual([kind]);
    expect(await orderRow(orderId)).toMatchObject({ paid: 0, paid_at: null });
    expect((await offerOf(orderId)).settled_at).toBeNull();
  });

  it('blocks the courier while the offer can be paid, and frees it when the offer is cancelled', async () => {
    const orderId = await codOrder();
    await q("INSERT INTO courier_connections(account_id,provider,api_email,pickup_location) SELECT $1,'shiprocket','api@example.invalid','Primary' WHERE NOT EXISTS (SELECT 1 FROM courier_connections WHERE account_id=$1)", [A]);
    expect(await run(orderId)).toBe('sent');
    const [link] = await linksOf(orderId);
    await expect(requestShipment(asAdmin, orderId, DIMS)).rejects.toMatchObject({ code: 'prepaid_offer_open', status: 409 });
    await q("UPDATE payment_links SET status='unknown' WHERE id=$1", [link.id]);
    await expect(requestShipment(asAdmin, orderId, DIMS)).rejects.toMatchObject({ code: 'prepaid_offer_open' });
    await q("UPDATE payment_links SET status='created' WHERE id=$1", [link.id]);
    await withJobScope({ accountId: A, role: 'owner' }, () => cancelPaymentLinkRecord(A, link.id));
    expect((await requestShipment(asAdmin, orderId, DIMS)).shipmentId).toBeTruthy();
    // With a courier booked, the order gets no offer any more.
    const booked = await codOrder();
    await courier(booked);
    expect(await run(booked)).toBe('shipment_live');
    expect(await offerOf(booked)).toBeUndefined();
  });

  it('refuses dispatch and delivery by hand while the offer can be paid, and allows them once it is cancelled', async () => {
    const orderId = await codOrder();
    expect(await run(orderId)).toBe('sent');
    const open = { code: 'prepaid_offer_open', status: 409 };
    await expect(recordDispatch(asAgent, orderId, { from: 'confirmed' })).rejects.toMatchObject(open);
    await expect(recordDelivery(asAgent, orderId, { from: 'confirmed' })).rejects.toMatchObject(open);
    expect((await getOrder(asAgent, orderId)).prepaid_offer).toMatchObject({ holds: 'open' });
    // Paid at the provider but not settled yet: still held, however long, and the refusal says so.
    const [link] = await linksOf(orderId);
    await q("UPDATE payment_links SET status='paid', expires_at=now()-interval '9 days' WHERE id=$1", [link.id]);
    const paid = { code: 'prepaid_offer_paid', status: 409 };
    await expect(recordDispatch(asAgent, orderId)).rejects.toMatchObject(paid);
    await expect(recordDelivery(asAgent, orderId, { from: 'confirmed' })).rejects.toMatchObject(paid);
    await q("INSERT INTO courier_connections(account_id,provider,api_email,pickup_location) SELECT $1,'shiprocket','api@example.invalid','Primary' WHERE NOT EXISTS (SELECT 1 FROM courier_connections WHERE account_id=$1)", [A]);
    await expect(requestShipment(asAdmin, orderId, DIMS)).rejects.toMatchObject(paid);
    expect((await getOrder(asAgent, orderId)).prepaid_offer).toMatchObject({ holds: 'paid' });
    await q("UPDATE payment_links SET status='created' WHERE id=$1", [link.id]);
    expect(await orderRow(orderId)).toMatchObject({ status: 'confirmed', paid: 0 });
    await withJobScope({ accountId: A, role: 'owner' }, () => cancelPaymentLinkRecord(A, link.id));
    await recordDispatch(asAgent, orderId, { from: 'confirmed' });
    await recordDelivery(asAgent, orderId, { from: 'dispatched' });
    expect((await orderRow(orderId)).status).toBe('fulfilled');
  });

  it('refuses an edit while the offer is paid but not recorded yet, and the payment then settles', async () => {
    const orderId = await checkoutOrder(await person());
    expect(await run(orderId)).toBe('sent');
    const linkId = await pays(orderId);
    await q("UPDATE payment_links SET status='paid' WHERE id=$1", [linkId]);
    const edit = { expectedVersion: 0, lines: [{ variantId: variant, qty: 2 }] };
    await expect(previewOrderEdit(asAdmin, orderId, edit)).rejects.toMatchObject({ code: 'payment_link_paid', status: 409 });
    await expect(editOrder(asAdmin, orderId, { ...edit, reason: 'one more', clientRequestId: randomUUID(), refundedOutside: false })).rejects.toMatchObject({ code: 'payment_link_paid' });
    expect((await getOrderEditState(asAdmin, orderId)).blocked).toBe('payment_link_paid');
    expect(await verifyAndSettle(A, linkId)).toMatchObject([{ kind: 'settled' }]);
    expect(await orderRow(orderId)).toMatchObject({ status: 'paid', paid: 52_155, total: 54_900 });
    expect(await exceptions(orderId)).toEqual([]);
  });

  it('stops holding the order some hours after the link ended, even when nobody could read it again', async () => {
    const orderId = await codOrder();
    expect(await run(orderId)).toBe('sent');
    const [link] = await linksOf(orderId);
    await q("UPDATE payment_links SET expires_at=now()-interval '1 hour' WHERE id=$1", [link.id]);
    await expect(recordDispatch(asAgent, orderId)).rejects.toMatchObject({ code: 'prepaid_offer_open' });
    await q("UPDATE payment_links SET expires_at=now()-interval '7 hours' WHERE id=$1", [link.id]);
    await recordDispatch(asAgent, orderId);
    expect((await orderRow(orderId)).status).toBe('dispatched');
  });

  it('makes no link when a courier is booked between the offer and its link', async () => {
    const orderId = await codOrder();
    h.create.mockResolvedValue({ outcome: 'unknown' });
    await expect(run(orderId)).rejects.toThrow();
    await q('DELETE FROM payment_links WHERE order_id=$1', [orderId]);
    h.create.mockReset().mockImplementation(h.make);
    await courier(orderId);
    expect(await run(orderId)).toBe('shipment_live');
    expect(await offerOf(orderId)).toMatchObject({ status: 'skipped', reason: 'shipment_live' });
    await expect(createPaymentLinkRecord({ accountId: A, actor: { kind: 'bot' }, amountMinor: 95_000, currency: 'INR', orderId, referenceId: codPrepaidReference(orderId) }))
      .rejects.toMatchObject({ code: 'cash_on_delivery' });
    expect(h.create).not.toHaveBeenCalled();
  });

  it('never makes a second link while the first is unclear, and frees the order after the last attempt', async () => {
    const orderId = await codOrder();
    h.create.mockResolvedValue({ outcome: 'unknown' });
    await expect(run(orderId)).rejects.toThrow();
    await expect(run(orderId)).rejects.toThrow();
    expect(await linksOf(orderId)).toHaveLength(1);
    expect(await run(orderId, LAST)).toBe('link_unknown');
    expect(await offerOf(orderId)).toMatchObject({ status: 'failed', reason: 'link_unknown' });
    const [job] = await cancelJobs((await linksOf(orderId))[0].id);
    expect(job.run_at.getTime()).toBeGreaterThan(Date.now() + 20 * 60_000);
    expect(h.text).not.toHaveBeenCalled();
  });

  it('refunds what was really paid, in part and in full', async () => {
    const orderId = await codOrder();
    await run(orderId);
    await verifyAndSettle(A, await pays(orderId));
    const paymentId = (await offerOf(orderId)).payment_id;
    const refund = async (amountMinor: number) => {
      const { refundId } = await requestRefund(asAdmin, { paymentId, amountMinor, reason: 'customer_request', restock: false });
      await withJobScope({ accountId: A, role: 'owner' }, () => handleRefundJob(A, { refundId, attempt: 1 }));
    };
    await expect(refund(100_000)).rejects.toMatchObject({ code: 'amount_exceeds' });
    await refund(5_000);
    expect((await orderRow(orderId)).refund_state).toBe('partial');
    await refund(90_000);
    expect((await orderRow(orderId)).refund_state).toBe('full');
  });

  it.each([
    ['opted out', 'opted_out', async (p: Person) => q("UPDATE contacts SET opted_out_at=now() WHERE id=$1", [p.id]), {}],
    ['blocked', 'contact_blocked', async (p: Person) => q("UPDATE contacts SET blocked_at=now() WHERE id=$1", [p.id]), {}],
    ['taken over by an agent', 'bot_paused', async (p: Person) => q("UPDATE conversations SET bot_paused=true WHERE id=$1", [p.conversation]), {}],
    ['without a chat', null, async (p: Person) => q('DELETE FROM conversations WHERE id=$1', [p.conversation]), { conversation_id: null }],
    ['of a connected store', 'external_order', async () => undefined, { source: 'shopify', external_id: `x${seed}` }],
    ['not confirmed yet', 'cod_not_confirmed', async () => undefined, { cod_confirmation: 'pending' }],
    ['declined by the buyer', 'cod_not_confirmed', async () => undefined, { cod_confirmation: 'declined' }],
    ['paid already', 'order_not_eligible', async () => undefined, { paid_at: new Date() }],
    ['paid online', 'order_not_eligible', async () => undefined, { payment_method: 'online' }],
    ['too small for a discount', 'no_discount', async () => undefined, { total_minor: 100, subtotal_minor: 100 }],
    ['outside the window without a template', 'no_template', async (p: Person) => q("UPDATE messages SET created_at=now()-interval '3 days' WHERE conversation_id=$1", [p.conversation]), {}],
  ] as const)('makes no offer for an order %s', async (_name, code, change, over) => {
    const buyer = await person();
    await change(buyer);
    const orderId = await codOrder(over, buyer);
    const result = await run(orderId);
    if (code) expect(result).toBe(code);
    else expect(result).not.toBe('sent');
    expect([await offerOf(orderId), await linksOf(orderId)]).toEqual([undefined, []]);
    expect(h.text).not.toHaveBeenCalled();
    expect(h.template).not.toHaveBeenCalled();
  });

  it('makes no offer while the workspace has it off', async () => {
    await settings('cod_prepaid_enabled=false');
    const orderId = await codOrder();
    expect(await run(orderId)).toBe('disabled');
    expect(await offerOf(orderId)).toBeUndefined();
  });

  it('sends the marketing template outside the window', async () => {
    await settings("cod_prepaid_template_name='pay_now', cod_prepaid_template_language='en'");
    const orderId = await codOrder({}, await person(new Date(Date.now() - 3 * 86_400_000)));
    expect(await run(orderId)).toBe('sent');
    expect(h.text).not.toHaveBeenCalled();
    const args = h.template.mock.calls[0][0];
    expect(args.templateName).toBe('pay_now');
    expect(args.params).toEqual(['Asha', expect.any(String), expect.stringContaining('50'), expect.stringContaining('950'), expect.stringContaining('https://rzp.io/l/')]);
  });

  it('gives the weekly slot back when the template was refused before WhatsApp was called', async () => {
    vi.stubEnv('SEND_GUARD_ENABLED', 'true');
    await settings("cod_prepaid_template_name='pay_now', cod_prepaid_template_language='en'");
    const orderId = await codOrder({}, await person(new Date(OPEN.getTime() - 3 * 86_400_000)));
    await q('INSERT INTO send_guard_settings(account_id,weekly_marketing_limit) VALUES($1,2)', [A]);
    const slots = async () => (await q('SELECT count(*)::int AS n FROM send_guard_ledger WHERE account_id=$1 AND guard_key=$2', [A, codPrepaidOfferIntentKey(orderId)]))[0].n;
    let during = -1;
    h.template.mockImplementationOnce(async () => { during = await slots(); throw new NotDispatchedError('refused'); });
    await expect(run(orderId, meta, OPEN)).rejects.toThrow();
    expect([during, await slots()]).toEqual([1, 0]);
    expect(await run(orderId, meta, OPEN)).toBe('provider_rejected');
    expect(h.template).toHaveBeenCalledTimes(1);
    await q('DELETE FROM send_guard_settings WHERE account_id=$1', [A]);
  });

  it('gives the weekly slot back when the offer certainly never left, and keeps it when that is unclear', async () => {
    vi.stubEnv('SEND_GUARD_ENABLED', 'true');
    await settings("cod_prepaid_template_name='pay_now', cod_prepaid_template_language='en'");
    await q('INSERT INTO send_guard_settings(account_id,weekly_marketing_limit) VALUES($1,2)', [A]);
    const wrote = new Date(OPEN.getTime() - 3 * 86_400_000);
    const slots = async (orderId: string) => (await q('SELECT count(*)::int AS n FROM send_guard_ledger WHERE account_id=$1 AND guard_key=$2', [A, codPrepaidOfferIntentKey(orderId)]))[0].n;
    try {
      const after = async (error: Error) => {
        const orderId = await codOrder({}, await person(wrote));
        let during = -1;
        h.template.mockImplementationOnce(async () => { during = await slots(orderId); throw error; });
        const ended = await run(orderId, meta, OPEN).catch(() => 'unclear');
        return [during, await slots(orderId), ended];
      };
      // The sender's own checks, before WhatsApp is called: a person took the chat over, or the workspace was suspended meanwhile.
      expect(await after(new BotRepliesPausedError())).toEqual([1, 0, 'bot_paused']);
      expect(await after(new WorkspaceSuspendedError('admin'))).toEqual([1, 0, 'workspace_suspended']);
      expect(await after(new Error('socket hang up'))).toEqual([1, 1, 'unclear']);
      // The job ended before its send was claimed; the next attempt takes a slot again and sends.
      const early = await codOrder({}, await person(wrote));
      h.auditFails = true;
      await expect(run(early, meta, OPEN)).rejects.toThrow('database away');
      h.auditFails = false;
      expect([await intents(early), await slots(early)]).toEqual([[], 0]);
      expect(await run(early, meta, OPEN)).toBe('sent');
      expect(await slots(early)).toBe(1);
    } finally {
      h.auditFails = false;
      await q('DELETE FROM send_guard_settings WHERE account_id=$1', [A]);
    }
  });

  it('cancels the link of an offer WhatsApp refused', async () => {
    const orderId = await codOrder();
    h.text.mockRejectedValue(new MetaApiError('refused', { httpStatus: 400, code: 131026 }));
    expect(await run(orderId)).toBe('provider_rejected');
    expect(await offerOf(orderId)).toMatchObject({ status: 'failed', reason: 'provider_rejected' });
    const [link] = await linksOf(orderId);
    const [job] = await cancelJobs(link.id);
    await withJobScope({ accountId: A, role: 'owner' }, () => handleCancelLinkJob(A, job.payload));
    expect((await linksOf(orderId))[0].status).toBe('cancelled');
    expect(await run(orderId)).toBe('already_offered');
    expect(h.text).toHaveBeenCalledTimes(1);
  });

  it('records an offer our own checks stopped as not sent: not under Needs review, its link cancelled, never tried again', async () => {
    for (const [error, reason] of [[new BotRepliesPausedError(), 'bot_paused'], [new WorkspaceSuspendedError('admin'), 'workspace_suspended']] as const) {
      const orderId = await codOrder();
      h.text.mockReset().mockRejectedValueOnce(error).mockResolvedValue({ whatsapp_message_id: 'wamid.text' });
      expect(await run(orderId)).toBe(reason);
      expect(await offerOf(orderId)).toMatchObject({ status: 'skipped', reason });
      expect(await intents(orderId)).toEqual([{ status: 'failed' }]);
      const [{ contact }] = await q('SELECT contact_id::text AS contact FROM orders WHERE id=$1', [orderId]);
      expect((await listNeedsReview(asAdmin)).items.filter((i) => i.contact?.id === contact)).toEqual([]);
      expect(await cancelJobs((await linksOf(orderId))[0].id)).toHaveLength(1);
      expect(await run(orderId)).toBe('already_offered');
      expect(h.text).toHaveBeenCalledTimes(1);
    }
  });

  it('keeps an unclear send for staff, never repeats it by itself, and sends once more after "Send again"', async () => {
    const orderId = await codOrder();
    h.text.mockRejectedValueOnce(new Error('socket hang up'));
    await expect(run(orderId)).rejects.toThrow();
    expect(await run(orderId, LAST)).not.toBe('sent');
    expect(await offerOf(orderId)).toMatchObject({ status: 'outcome_unknown' });
    expect(h.text).toHaveBeenCalledTimes(1);
    const [link] = await linksOf(orderId);
    expect([link.status, await cancelJobs(link.id)]).toEqual(['created', []]);
    // The unclear send is listed for admins with its customer and chat; "Send again" sends once more.
    const buyer = (await q('SELECT contact_id::text AS contact, conversation_id::text AS conversation FROM orders WHERE id=$1', [orderId]))[0];
    const item = (await listNeedsReview(asAdmin)).items.find((i) => i.contact?.id === buyer.contact)!;
    expect(item).toMatchObject({ kind: 'order', conversation_id: buyer.conversation });
    await resolveNeedsReview(asAdmin, item.id, 'send_again');
    expect(await run(orderId)).toBe('sent');
    expect(h.text).toHaveBeenCalledTimes(2);
    expect(await linksOf(orderId)).toHaveLength(1);
    expect(await run(orderId)).toBe('already_offered');
  });

  it('keeps the link of an unclear offer the buyer may have, also when the one after "Send again" is stopped', async () => {
    const again = async () => {
      const orderId = await codOrder();
      h.text.mockRejectedValueOnce(new Error('socket hang up'));
      await expect(run(orderId)).rejects.toThrow();
      const [intent] = await q('SELECT id::text AS id FROM outbound_intents WHERE idempotency_key=$1', [`${A}:${codPrepaidOfferIntentKey(orderId)}`]);
      await resolveNeedsReview(asAdmin, intent.id, 'send_again');
      return orderId;
    };
    const kept = async (orderId: string) => {
      expect(await offerOf(orderId)).toMatchObject({ status: 'outcome_unknown', reason: 'uncertain' });
      const [link, ...more] = await linksOf(orderId);
      expect([link.status, more, await cancelJobs(link.id)]).toEqual(['created', [], []]);
    };
    // Stopped during the send, before WhatsApp is called.
    const during = await again();
    h.text.mockRejectedValueOnce(new BotRepliesPausedError());
    expect(await run(during)).toBe('bot_paused');
    await kept(during);
    expect(await run(during)).toBe('already_offered');
    // Stopped while planning it.
    const planned = await again();
    h.text.mockClear();
    await q('UPDATE conversations SET bot_paused=true WHERE id=(SELECT conversation_id FROM orders WHERE id=$1)', [planned]);
    expect(await run(planned)).toBe('bot_paused');
    await kept(planned);
    expect(h.text).not.toHaveBeenCalled();
  });

  it('records an unclear offer as sent after "It was sent", without sending again', async () => {
    const orderId = await codOrder();
    h.text.mockRejectedValueOnce(new Error('socket hang up'));
    await expect(run(orderId)).rejects.toThrow();
    const [intent] = await q('SELECT id::text AS id FROM outbound_intents WHERE idempotency_key=$1', [`${A}:${codPrepaidOfferIntentKey(orderId)}`]);
    await resolveNeedsReview(asAdmin, intent.id, 'was_sent');
    const [job] = (await jobsOf('commerce.cod_prepaid_offer', orderId)).filter((j) => j.dedupe_key === `needs-review:${intent.id}`);
    vi.stubEnv('COD_TO_PREPAID_ENABLED', '');
    expect(await run(job.payload.orderId, { ...meta, jobId: job.id })).toBe('sent');
    expect(await offerOf(orderId)).toMatchObject({ status: 'sent', reason: null });
    expect(h.text).toHaveBeenCalledTimes(1);
  });

  it('waits for quiet hours to end, and sends at once with the guard off', async () => {
    vi.stubEnv('SEND_GUARD_ENABLED', 'true');
    const buyer = await person(new Date(NIGHT.getTime() - 60_000));
    const orderId = await codOrder({}, buyer);
    expect(await run(orderId, meta, NIGHT)).toBe('held_quiet_hours');
    expect([await offerOf(orderId), await linksOf(orderId)]).toEqual([undefined, []]);
    const held = await jobsOf('commerce.cod_prepaid_offer', orderId);
    expect(held).toEqual([expect.objectContaining({ dedupe_key: `cod_prepaid:${orderId}:guard:${OPEN.getTime()}:${meta.jobId}`, run_at: OPEN })]);
    // A worker whose clock runs behind the database starts the wake-up a moment early: that job must be able to wait once more.
    const woken = { ...meta, jobId: held[0].id };
    expect(await run(orderId, woken, new Date(OPEN.getTime() - 1000))).toBe('held_quiet_hours');
    expect((await jobsOf('commerce.cod_prepaid_offer', orderId)).map((j) => j.dedupe_key)).toContain(`cod_prepaid:${orderId}:guard:${OPEN.getTime()}:${woken.jobId}`);
    expect(await jobsOf('commerce.cod_prepaid_offer', orderId)).toHaveLength(2);
    expect(h.text).not.toHaveBeenCalled();
    expect(await run(orderId, meta, OPEN)).toBe('sent');

    vi.stubEnv('SEND_GUARD_ENABLED', '');
    const now = await codOrder({}, await person(new Date(NIGHT.getTime() - 60_000)));
    expect(await run(now, meta, NIGHT)).toBe('sent');
  });

  it('keeps every row inside its workspace, and lets only the worker write the proof', async () => {
    const orderId = await codOrder();
    await run(orderId);
    expect(await handleCodPrepaidOfferJob(B, { orderId }, meta)).toBe('order_missing');
    const read = (ctx: Parameters<typeof withTenant>[0]) => withTenant(ctx, (tx) => tx.$queryRaw<{ id: string }[]>`SELECT id FROM cod_prepaid_offers WHERE order_id=${orderId}::uuid`);
    expect(await read(asAgent)).toHaveLength(1);
    expect(await read(asB)).toHaveLength(0);
    await expect(withTenant(asAdmin, (tx) => tx.$executeRaw`UPDATE cod_prepaid_offers SET discount_minor=1 WHERE order_id=${orderId}::uuid`)).rejects.toThrow(/permission denied/);
    await expect(withTenant(asAdmin, (tx) => tx.$executeRaw`INSERT INTO cod_prepaid_offers(id,order_id,reference_id,currency,order_due_minor,percent_bps,discount_minor,amount_minor,expires_at)
      VALUES(gen_random_uuid(),${orderId}::uuid,'co_00000000000000000000000000000000','INR',1000,5000,500,500,now())`)).rejects.toThrow(/permission denied/);
    await expect(worker((tx) => tx.$executeRaw`UPDATE cod_prepaid_offers SET account_id=${B}::uuid WHERE order_id=${orderId}::uuid`)).rejects.toThrow();
    // Settings: agents read, admins write.
    const change = (ctx: Parameters<typeof withTenant>[0]) => withTenant(ctx, (tx) => tx.$executeRaw`UPDATE payment_nudge_settings SET cod_prepaid_valid_hours=7 WHERE account_id=${A}::uuid`);
    expect([await change(asAgent), await change(asB), await change(asAdmin)]).toEqual([0, 0, 1]);
  });
});
