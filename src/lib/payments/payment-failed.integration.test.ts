import { createHmac, randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { requestChatDelete } from '@/lib/inbox/chat-delete-job';
import { withTenant } from '@/lib/db/tenant';
import { withJobScope } from '@/lib/jobs/scope';
import { encrypt } from '@/lib/whatsapp/encryption';

// Backlog 348 on PostgreSQL. The network (Razorpay and Meta) is the only fake: the webhook route, receipts, jobs, the
// refund trigger, rules, the send checks, RLS and the settlement are real.
import { POST as webhook } from '@/app/api/payments/razorpay/webhook/[accountId]/route';
import { contactTimeline } from '@/lib/events/timeline';
import { handleEventDispatchJob } from '@/lib/events/dispatch';
import { handleFailedPaymentJob } from './payment-failed';
import { savePaymentProvider } from './providers';
import { syncProviderRefunds } from './refunds';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;
process.env.ENCRYPTION_KEY ??= 'a'.repeat(64);

const A = randomUUID(), B = randomUUID(), adminA = randomUUID(), adminB = randomUUID(), number = randomUUID();
const SECRET = 'test-only-hook';
const seed = String(Date.now()).slice(-8);
let owner: pg.Client;
let n = 0;
/** The live flows that listen on the two events, by trigger. */
const flows: Record<string, string> = {};

type Raw = Record<string, unknown>;
const gateway = new Map<string, Raw>();
let sent: string[] = [];
const q = async (sql: string, params: unknown[] = []) => (await owner.query(sql, params)).rows;
const id = async (sql: string, params: unknown[]) => (await q(sql, params))[0].id as string;
const scoped = <T>(account: string, op: () => Promise<T>) => withJobScope({ accountId: account, role: 'owner' as const }, op);

async function fakeFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.hostname === 'api.razorpay.com') {
    const body = gateway.get(url.pathname.replace('/v1', ''));
    if (body === undefined) return Response.json({ error: { code: 'BAD_REQUEST_ERROR' } }, { status: 404 });
    return Response.json(body, { status: body.down ? 503 : body.refused ? 400 : 200 });
  }
  if (url.hostname === 'graph.facebook.com') {
    sent.push(String(init?.body ?? ''));
    return Response.json({ messages: [{ id: `wamid.${randomUUID()}` }] });
  }
  throw new Error(`unexpected request to ${url.hostname}`);
}

/** A contact with an open chat, and a payment link sent in it that the gateway knows under its own order. */
async function link(account = A) {
  const k = `${seed}${++n}`;
  const user = account === A ? adminA : adminB;
  const contact = await id('INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,$3,$4) RETURNING id', [account, user, 'Asha', `+9198${k.padStart(10, '0').slice(-10)}`]);
  const conversation = account === A
    ? await id('INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id) VALUES($1,$2,$3,$4) RETURNING id', [account, user, contact, number]) : null;
  if (conversation) await q("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text) VALUES($1,$2,'customer','text','hi')", [account, conversation]);
  const reference = `in_reference${k.padStart(20, "0")}`, plink = `plink_L${k}`, order = `order_O${k}`;
  const linkId = await id(`INSERT INTO payment_links(account_id,provider,provider_link_id,reference_id,short_url,amount_minor,currency,contact_id,conversation_id,status,expires_at)
    VALUES($1,'razorpay',$2,$3,'https://rzp.io/i/x',50000,'INR',$4,$5,'created',now() + interval '1 day') RETURNING id`, [account, plink, reference, contact, conversation]);
  gateway.set(`/orders/${order}`, { id: order, amount: 50000, currency: 'INR', status: 'attempted', receipt: reference, notes: [] });
  gateway.set(`/payment_links/${plink}`, { id: plink, reference_id: reference, status: 'created', amount: 50000, amount_paid: 0, currency: 'INR', short_url: 'https://rzp.io/i/x',
    payments: [{ payment_id: `pay_X${k}`, amount: 50000, status: 'failed' }] });
  attempts(order, 'failed');
  return { contact, conversation, linkId, plink, order, reference, k };
}
/** Every payment attempt the gateway knows on an order. */
const attempts = (order: string, ...statuses: string[]) => gateway.set(`/orders/${order}/payments`, { items: statuses.map((status) => ({ status })) });
const runs = (contact: string) => q('SELECT flow_id, conversation_id, status FROM flow_runs WHERE contact_id=$1 ORDER BY started_at', [contact]);
type Made = Awaited<ReturnType<typeof link>>;

/** One payment.failed delivery through the real route. */
async function fail(order: string, attempt: string, account = A, secret = SECRET) {
  const raw = JSON.stringify({ event: 'payment.failed', payload: { payment: { entity: { id: `pay_${attempt}`, order_id: order, status: 'failed' } } } });
  const res = await webhook(new Request('http://localhost/hook', { method: 'POST', body: raw, headers: {
    'x-razorpay-signature': createHmac('sha256', secret).update(raw).digest('hex'), 'x-razorpay-event-id': `evt_${attempt}` } }), { params: Promise.resolve({ accountId: account }) });
  return res.status;
}
const checks = (account = A) => q("SELECT payload, extract(epoch FROM run_at - created_at)::int AS delay FROM jobs WHERE tenant_id=$1 AND type='payments.failed_check' ORDER BY created_at", [account]);
async function runChecks(account = A): Promise<string[]> {
  const jobs = await q("DELETE FROM jobs WHERE tenant_id=$1 AND type='payments.failed_check' RETURNING payload", [account]);
  return Promise.all(jobs.map((job) => scoped(account, () => handleFailedPaymentJob(account, job.payload))));
}
/** Runs the dispatch jobs of the two payment events, each twice as a retried job would. */
async function dispatchAll() {
  const jobs = await q(`DELETE FROM jobs j USING domain_events e WHERE j.tenant_id=$1 AND j.type='events.dispatch' AND e.id=(j.payload->>'eventId')::uuid
    AND e.type IN ('payment.failed','refund.completed') RETURNING j.payload`, [A]);
  for (const job of jobs) for (let i = 0; i < 2; i++) await scoped(A, () => handleEventDispatchJob(A, job.payload));
  return jobs.length;
}
const events = (subject: string) => q('SELECT type,subject_kind,contact_id,data FROM domain_events WHERE subject_id=$1 ORDER BY occurred_at', [subject]);
const failedAt = async (made: Made) => (await q('SELECT last_failed_at FROM payment_links WHERE id=$1', [made.linkId]))[0].last_failed_at as Date | null;

async function payment(made: Made, providerPaymentId: string) {
  return id(`INSERT INTO customer_payments(account_id,source,provider_payment_id,payment_link_id,amount_minor,currency,status,settlement,captured_at)
    VALUES($1,'razorpay',$2,$3,50000,'INR','captured','unattached',now()) RETURNING id`, [A, providerPaymentId, made.linkId]);
}
const refundsAre = (pay: string, refunds: { id: string; amount: number; status?: string }[]) =>
  gateway.set(`/payments/${pay}/refunds`, { items: refunds.map((r) => ({ payment_id: pay, currency: 'INR', status: 'processed', notes: [], ...r })) });
const refundEvents = (paymentId: string) => q(`SELECT e.contact_id, e.data FROM domain_events e WHERE e.account_id=$1 AND e.type='refund.completed'
  AND e.data->>'payment_id'=$2 ORDER BY (e.data->>'amount_minor')::int`, [A, paymentId]);

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('Payment failed and refund completed on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await q('SELECT current_database() AS name'))[0].name)) throw new Error('Requires an isolated test database');
    const [app] = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    const [worker] = await getWorkerPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (app.role !== 'bodhinox_app' || worker.role !== 'bodhinox_worker') throw new Error('Requires constrained test credentials');
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Failed pay', 'test-only-hash' FROM unnest($1::uuid[]) x", [[adminA, adminB]]);
    await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Fail A',$2),($3,'Fail B',$4)", [A, adminA, B, adminB]);
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($3,$4,'owner')", [A, adminA, B, adminB]);
    await q("INSERT INTO whatsapp_config(id,account_id,user_id,phone_number_id,access_token,status,is_default) VALUES($1,$2,$3,$4,$5,'connected',true)", [number, A, adminA, `pn-${A}`, encrypt('test-token')]);
    for (const [account, user] of [[A, adminA], [B, adminB]])
      await withTenant({ accountId: account, userId: user, role: 'owner' }, (tx) => savePaymentProvider(tx, account, { keyId: 'rzp_test_FailKey00001', keySecret: 'test-only', webhookSecret: SECRET }));
    for (const [trigger, text] of [['payment_failed', 'Try again'], ['refund_completed', 'Refunded {{vars.event_amount_minor}}']]) {
      const rule = await id("INSERT INTO automations(account_id,user_id,name,trigger_type,trigger_config,is_active,channel) VALUES($1,$2,$3,$3,'{}',true,'whatsapp') RETURNING id", [A, adminA, trigger]);
      await q("INSERT INTO automation_steps(account_id,automation_id,step_type,step_config,position) VALUES($1,$2,'send_message',$3,0)", [A, rule, JSON.stringify({ text })]);
      const flow = flows[trigger] = await id("INSERT INTO flows(account_id,user_id,name,trigger_type,trigger_config,channel_scope,entry_node_id) VALUES($1,$2,$3,$3,'{}','whatsapp','start') RETURNING id", [A, adminA, trigger]);
      const version = await id(`INSERT INTO flow_versions(account_id,flow_id,version,trigger_type,trigger_config,entry_node_id,fallback_policy,channel_scope,nodes,published_by)
        VALUES($1,$2,1,$3,'{}','start','{}','whatsapp',$4,$5) RETURNING id`, [A, flow, trigger, JSON.stringify([
        { node_key: 'start', node_type: 'start', config: { next_node_key: 'done' } }, { node_key: 'done', node_type: 'end', config: {} }]), adminA]);
      await q("UPDATE flows SET published_version_id=$1, status='active' WHERE id=$2", [version, flow]);
    }
  });
  beforeEach(() => {
    vi.stubEnv('PAYMENT_EVENT_TRIGGERS_ENABLED', 'true');
    vi.stubGlobal('fetch', fakeFetch);
    sent = [];
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
  afterAll(async () => {
    if (owner) {
      await q('DELETE FROM jobs WHERE tenant_id = ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM webhook_receipts WHERE dedupe_key LIKE $1 OR dedupe_key LIKE $2', [`razorpay:${A}:%`, `razorpay:${B}:%`]);
      await q('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM auth_users WHERE id = ANY($1::uuid[])', [[adminA, adminB]]);
      await owner.end();
    }
    await disconnectDatabases();
  });

  it('five failures of one link give one event, one message and one flow run, ten minutes later', async () => {
    const made = await link();
    for (let i = 0; i < 5; i++) expect(await fail(made.order, `F${made.k}a${i}`)).toBe(200);
    expect(await fail(made.order, `F${made.k}a0`)).toBe(200); // the same delivery again
    expect((await checks()).map((job) => job.delay)).toEqual([600, 600, 600, 600, 600]);
    expect(await events(made.linkId)).toEqual([]);
    // All five at once, as several workers would.
    expect((await runChecks()).sort()).toEqual(['already_recorded', 'already_recorded', 'already_recorded', 'already_recorded', 'recorded']);
    expect(await events(made.linkId)).toEqual([{ type: 'payment.failed', subject_kind: 'payment_link', contact_id: made.contact,
      data: { payment_link_id: made.linkId, order_id: null, appointment_id: null, conversation_id: made.conversation, amount_minor: 50000, currency: 'INR', source: 'razorpay' } }]);
    expect(await failedAt(made)).not.toBeNull();
    expect((await q('SELECT status FROM payment_links WHERE id=$1', [made.linkId]))[0].status).toBe('created');
    expect(await dispatchAll()).toBe(1);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('Try again');
    expect(await runs(made.contact)).toEqual([{ flow_id: flows.payment_failed, conversation_id: made.conversation, status: 'completed' }]);
    expect((await q("SELECT DISTINCT status FROM webhook_receipts WHERE dedupe_key LIKE $1", [`razorpay:${A}:evt_F${made.k}%`]))).toEqual([{ status: 'processed' }]);
  });

  it('failed and then paid sends nothing, and the payment is applied', async () => {
    const made = await link();
    await fail(made.order, `F${made.k}`);
    const pay = `pay_P${made.k}`;
    gateway.set(`/payment_links/${made.plink}`, { id: made.plink, reference_id: made.reference, status: 'paid', amount: 50000, amount_paid: 50000, currency: 'INR',
      payments: [{ payment_id: pay, amount: 50000, status: 'captured' }] });
    gateway.set(`/payments/${pay}`, { id: pay, amount: 50000, currency: 'INR', status: 'captured', captured: true, method: 'upi' });
    expect(await runChecks()).toEqual(['link_closed']);
    expect((await q('SELECT status FROM payment_links WHERE id=$1', [made.linkId]))[0].status).toBe('paid');
    expect((await events(made.linkId)).length + (await dispatchAll())).toBe(0);
    expect([sent, await failedAt(made)]).toEqual([[], null]);
  });

  it('waits while another attempt is under way, and records the event once that one failed too', async () => {
    const made = await link();
    await fail(made.order, `F${made.k}`);
    for (const status of ['created', 'authorized']) {
      attempts(made.order, 'failed', status);
      expect(await runChecks(), status).toEqual(['pending']);
    }
    expect((await checks()).map((job) => [job.payload.recheck, job.delay])).toEqual([[2, 600]]);
    expect([await events(made.linkId), await failedAt(made)]).toEqual([[], null]);
    attempts(made.order, 'failed', 'failed');
    expect(await runChecks()).toEqual(['recorded']);
    await dispatchAll();
  });

  it('stops silently after three more looks when an attempt, or the state of the link, stays unclear', async () => {
    const pending = await link(), unknown = await link();
    attempts(pending.order, 'failed', 'created');
    gateway.set(`/payment_links/${unknown.plink}`, { ...gateway.get(`/payment_links/${unknown.plink}`)!, status: 'something_new' });
    for (const made of [pending, unknown]) {
      await fail(made.order, `F${made.k}`);
      const results: string[] = [];
      while ((await checks()).length) results.push(...await runChecks());
      expect(results).toEqual(['pending', 'pending', 'pending', 'still_pending']);
      expect([await events(made.linkId), await failedAt(made)]).toEqual([[], null]);
    }
  });

  it('a link or an order paid between the event and its dispatch starts no rule and no flow', async () => {
    const byLink = await link(), byOrder = await link();
    const order = await id("INSERT INTO orders(account_id,source,contact_id,currency,subtotal_minor,total_minor,status) VALUES($1,'manual',$2,'INR',50000,50000,'awaiting_payment') RETURNING id", [A, byOrder.contact]);
    await q('UPDATE payment_links SET order_id=$2 WHERE id=$1', [byOrder.linkId, order]);
    for (const made of [byLink, byOrder]) await fail(made.order, `F${made.k}`);
    expect(await runChecks()).toEqual(['recorded', 'recorded']);
    await q("UPDATE payment_links SET status='paid', paid_at=now() WHERE id=$1", [byLink.linkId]);
    await q("UPDATE orders SET status='paid', paid_at=now(), amount_paid_minor=50000 WHERE id=$1", [order]);
    expect(await dispatchAll()).toBe(2);
    expect([sent, await runs(byLink.contact), await runs(byOrder.contact)]).toEqual([[], [], []]);
  });

  it('the message goes to the chat the link was sent in, not to a newer one on another number', async () => {
    const made = await link();
    const second = await id("INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,access_token,status,is_default) VALUES($1,$2,$3,$4,'connected',false) RETURNING id", [A, adminA, `pn2-${A}`, encrypt('test-token')]);
    const newer = await id("INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id,updated_at) VALUES($1,$2,$3,$4,now() + interval '1 hour') RETURNING id", [A, adminA, made.contact, second]);
    await q("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text) VALUES($1,$2,'customer','text','hi')", [A, newer]);
    await fail(made.order, `F${made.k}`);
    expect(await runChecks()).toEqual(['recorded']);
    await dispatchAll();
    expect(await q("SELECT conversation_id FROM messages WHERE conversation_id = ANY($1::uuid[]) AND sender_type<>'customer'", [[made.conversation, newer]])).toEqual([{ conversation_id: made.conversation }]);
    expect((await runs(made.contact)).map((run) => run.conversation_id)).toEqual([made.conversation]);
  });

  it('known limit: while another flow waits in the chat the flow does not start, the rule still sends', async () => {
    const made = await link();
    await q(`INSERT INTO flow_runs(account_id,flow_id,user_id,contact_id,conversation_id,status,current_node_key,transition_seq)
      VALUES($1,$2,$3,$4,$5,'active','start',1)`, [A, flows.refund_completed, adminA, made.contact, made.conversation]);
    await fail(made.order, `F${made.k}`);
    expect(await runChecks()).toEqual(['recorded']);
    await dispatchAll();
    expect((await runs(made.contact)).map((run) => run.flow_id)).toEqual([flows.refund_completed]);
    expect(sent).toHaveLength(1);
  });

  it('a request the gateway refuses (4xx) ends the check instead of retrying it', async () => {
    const made = await link();
    for (const path of [`/orders/${made.order}`, `/payment_links/${made.plink}`, `/orders/${made.order}/payments`]) {
      const body = gateway.get(path)!;
      gateway.set(path, { refused: true, error: { code: 'BAD_REQUEST_ERROR', description: 'The id provided does not exist' } });
      await fail(made.order, `F${made.k}${path.length}`);
      expect(await runChecks(), path).toEqual(['not_ours']);
      gateway.set(path, body);
    }
    expect([await checks(), await events(made.linkId)]).toEqual([[], []]);
  });

  it('an order paid another way, or a link that has expired, gives no event', async () => {
    const paid = await link(), expired = await link();
    const order = await id("INSERT INTO orders(account_id,source,contact_id,currency,subtotal_minor,total_minor,amount_paid_minor,status,paid_at) VALUES($1,'manual',$2,'INR',50000,50000,50000,'paid',now()) RETURNING id", [A, paid.contact]);
    await q('UPDATE payment_links SET order_id=$2 WHERE id=$1', [paid.linkId, order]);
    await q("UPDATE payment_links SET expires_at=now() - interval '1 minute' WHERE id=$1", [expired.linkId]);
    await fail(paid.order, `F${paid.k}`);
    expect(await runChecks()).toEqual(['order_closed']);
    await fail(expired.order, `F${expired.k}`);
    expect(await runChecks()).toEqual(['link_expired']);
    expect([await failedAt(paid), await failedAt(expired)]).toEqual([null, null]);
  });

  it('a gateway failure keeps the check for a retry, which records the event once', async () => {
    const made = await link();
    await fail(made.order, `F${made.k}`);
    const [{ payload }] = await checks();
    const path = `/payment_links/${made.plink}`, body = gateway.get(path)!;
    gateway.set(path, { down: true });
    await expect(scoped(A, () => handleFailedPaymentJob(A, payload))).rejects.toThrow();
    expect(await failedAt(made)).toBeNull();
    gateway.set(path, body);
    expect(await runChecks()).toEqual(['recorded']);
    expect(await scoped(A, () => handleFailedPaymentJob(A, payload))).toBe('already_recorded');
    expect(await events(made.linkId)).toHaveLength(1);
    await dispatchAll();
  });

  it("another workspace's reference, an unknown order and a bad signature do nothing", async () => {
    const other = await link(B);
    // The same gateway account is connected to both workspaces, so A can read B's order.
    await fail(other.order, `F${other.k}`);
    await fail('order_NotOurs1', `F${other.k}x`);
    expect(await runChecks()).toEqual(['not_ours', 'not_ours']);
    expect(await fail(other.order, `F${other.k}y`, B, 'wrong')).toBe(401);
    expect([await checks(B), await events(other.linkId), await failedAt(other)]).toEqual([[], [], null]);
    // A job can only read a receipt of its own workspace.
    await fail(other.order, `F${other.k}z`, B);
    const [{ payload }] = await checks(B);
    await expect(scoped(A, () => handleFailedPaymentJob(A, payload))).rejects.toThrow('tenant mismatch');
  });

  it('switch off: the route stores nothing, a waiting check ends, and its event does not fire once the switch is on', async () => {
    const made = await link();
    await fail(made.order, `F${made.k}`);
    vi.stubEnv('PAYMENT_EVENT_TRIGGERS_ENABLED', '');
    expect(await fail(made.order, `F${made.k}off`)).toBe(200);
    expect(await checks()).toHaveLength(1);
    expect(await runChecks()).toEqual(['switched_off']);
    vi.stubEnv('PAYMENT_EVENT_TRIGGERS_ENABLED', 'true');
    expect([await checks(), await events(made.linkId), await failedAt(made)]).toEqual([[], [], null]);
  });

  it('an opted-out or blocked contact gets nothing, and a deleted chat does not break the event', async () => {
    for (const column of ['opted_out_at', 'blocked_at']) {
      const made = await link();
      await q(`UPDATE contacts SET ${column}=now() WHERE id=$1`, [made.contact]);
      await fail(made.order, `F${made.k}`);
      expect(await runChecks()).toEqual(['recorded']);
      await dispatchAll();
      expect(sent, column).toEqual([]);
    }
    // Neither the rule nor the flow writes into a chat that waits to be deleted.
    const leaving = await link();
    await fail(leaving.order, `F${leaving.k}`);
    await requestChatDelete({ accountId: A, userId: adminA, role: 'owner' }, leaving.conversation!, 'delete');
    expect(await runChecks()).toEqual(['recorded']);
    expect(await dispatchAll()).toBe(1);
    expect(sent).toEqual([]);
    const gone = await link();
    await fail(gone.order, `F${gone.k}`);
    await q('DELETE FROM conversations WHERE id=$1', [gone.conversation]);
    expect(await runChecks()).toEqual(['recorded']);
    expect(await dispatchAll()).toBe(1);
    expect((await q('SELECT conversation_id FROM payment_links WHERE id=$1', [gone.linkId]))[0].conversation_id).toBeNull();
    const erased = await link();
    await fail(erased.order, `F${erased.k}`);
    await q('DELETE FROM contacts WHERE id=$1', [erased.contact]);
    expect(await runChecks()).toEqual(['recorded']);
    sent = [];
    await dispatchAll();
    expect(sent).toEqual([]);
  });

  it('each completed refund gives one event with its own amount, however often it is delivered', async () => {
    const made = await link();
    const pay = `pay_R${made.k}`, paymentId = await payment(made, pay);
    refundsAre(pay, [{ id: `rfnd_A${made.k}`, amount: 10000 }, { id: `rfnd_B${made.k}`, amount: 5000, status: 'pending' }]);
    for (let i = 0; i < 2; i++) await scoped(A, () => syncProviderRefunds(A, pay));
    expect((await refundEvents(paymentId)).map((e) => e.data.amount_minor)).toEqual([10000]);
    // The rest is completed later: an event of its own.
    refundsAre(pay, [{ id: `rfnd_A${made.k}`, amount: 10000 }, { id: `rfnd_B${made.k}`, amount: 5000 }]);
    await Promise.all([1, 2].map(() => scoped(A, () => syncProviderRefunds(A, pay))));
    const rows = await refundEvents(paymentId);
    expect(rows.map((e) => [e.contact_id, e.data.amount_minor, e.data.payment_link_id, e.data.source])).toEqual([
      [made.contact, 5000, made.linkId, 'external'], [made.contact, 10000, made.linkId, 'external']]);
    await dispatchAll();
    expect(sent.map((body) => /Refunded \d+/.exec(body)?.[0]).sort()).toEqual(['Refunded 10000', 'Refunded 5000']);
    expect(await runs(made.contact)).toEqual([1, 2].map(() => ({ flow_id: flows.refund_completed, conversation_id: made.conversation, status: 'completed' })));
  });

  it('a refund while the switch is off is recorded silently and never fires later', async () => {
    const made = await link();
    const pay = `pay_S${made.k}`, paymentId = await payment(made, pay);
    refundsAre(pay, [{ id: `rfnd_S${made.k}`, amount: 700 }]);
    const types = async () => (await contactTimeline({ accountId: A, userId: adminA, role: 'owner' }, made.contact, null))!.events.map((e) => e.type);
    vi.stubEnv('PAYMENT_EVENT_TRIGGERS_ENABLED', '');
    await scoped(A, () => syncProviderRefunds(A, pay));
    expect(await refundEvents(paymentId)).toHaveLength(1);
    expect(await types()).not.toContain('refund.completed');
    expect(await dispatchAll()).toBe(1);
    vi.stubEnv('PAYMENT_EVENT_TRIGGERS_ENABLED', 'true');
    expect([await dispatchAll(), sent]).toEqual([0, []]);
    expect(await types()).toContain('refund.completed');
    // A viewer, who may not read payments, never sees it.
    expect((await contactTimeline({ accountId: A, userId: adminA, role: 'viewer' }, made.contact, null))!.events).toEqual([]);
  });

  it('the app role cannot mark a link as failed', async () => {
    const made = await link();
    await expect(withTenant({ accountId: A, userId: adminA, role: 'owner' }, (tx) =>
      tx.$executeRaw`UPDATE payment_links SET last_failed_at=now() WHERE id=${made.linkId}::uuid`)).rejects.toThrow();
  });
});
