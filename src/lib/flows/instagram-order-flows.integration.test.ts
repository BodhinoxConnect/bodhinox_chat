// Backlog 339 on PostgreSQL: an order or payment event starts the Instagram flow in the Instagram chat of its order, or the
// WhatsApp flow as before, and never both. Meta is the only fake: orders, the event triggers, the dispatch job, its intents,
// the engine, the 24-hour window, publishing and RLS are real.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { handleEventDispatchJob } from '@/lib/events/dispatch';
import { withJobScope } from '@/lib/jobs/scope';
import { encrypt } from '@/lib/whatsapp/encryption';
import { publishFlow } from './versions';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;
process.env.ENCRYPTION_KEY ??= 'a'.repeat(64);

const A = randomUUID(), B = randomUUID(), adminA = randomUUID(), adminB = randomUUID(), number = randomUUID();
const seed = String(Date.now()).slice(-8);
const ENV = {
  INSTAGRAM_ENABLED: 'true', INSTAGRAM_APP_ID: '123456', INSTAGRAM_APP_SECRET: 'test-only-secret',
  INSTAGRAM_WEBHOOK_VERIFY_TOKEN: 'test-only-verify', APP_URL: 'https://app.example.test',
  INSTAGRAM_ORDER_FLOWS_ENABLED: 'true', PAYMENT_EVENT_TRIGGERS_ENABLED: 'true',
};
let owner: pg.Client;
let igAccount = '';
let n = 0;
let sent: { host: string; body: string }[] = [];
/** Live flows by `<channel>:<trigger>`. */
const flows: Record<string, string> = {};

const q = async (sql: string, params: unknown[] = []) => (await owner.query(sql, params)).rows;
const id = async (sql: string, params: unknown[]) => (await q(sql, params))[0].id as string;

async function fakeFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (!/^graph\.(instagram|facebook)\.com$/.test(url.hostname)) throw new Error(`unexpected request to ${url.hostname}`);
  sent.push({ host: url.hostname, body: String(init?.body ?? '') });
  return url.hostname === 'graph.instagram.com'
    ? Response.json({ recipient_id: '1', message_id: `mid.${randomUUID()}` })
    : Response.json({ messages: [{ id: `wamid.${randomUUID()}` }] });
}

async function liveFlow(account: string, user: string, channel: string, trigger: string): Promise<string> {
  const nodes = [
    { node_key: 'start', node_type: 'start', config: { next_node_key: 'say' } },
    { node_key: 'say', node_type: 'send_message', config: { text: `${channel} ${trigger}`, next_node_key: 'done' } },
    { node_key: 'done', node_type: 'end', config: {} },
  ];
  const flow = await id(`INSERT INTO flows(account_id,user_id,name,trigger_type,channel_scope,entry_node_id) VALUES($1,$2,'After purchase',$3,$4,'start') RETURNING id`,
    [account, user, trigger, channel]);
  const version = await id(`INSERT INTO flow_versions(account_id,flow_id,version,trigger_type,trigger_config,entry_node_id,fallback_policy,channel_scope,nodes,published_by)
    VALUES($1,$2,1,$3,'{}'::jsonb,'start','{}'::jsonb,$4,$5,$6) RETURNING id`, [account, flow, trigger, channel, JSON.stringify(nodes), user]);
  await q("UPDATE flows SET published_version_id=$1, status='active' WHERE id=$2", [version, flow]);
  return flow;
}

/** A customer with an open Instagram chat and, unless told otherwise, an open WhatsApp chat. */
async function customer(opts: { whatsapp?: boolean; lastInstagram?: string } = {}) {
  const k = `${seed}${++n}`;
  const contact = await id('INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,$3,$4) RETURNING id', [A, adminA, 'Asha', `+9197${k.padStart(10, '0').slice(-10)}`]);
  await q('INSERT INTO contact_channel_identities(account_id,contact_id,instagram_account_id,external_id) VALUES($1,$2,$3,$4)', [A, contact, igAccount, `96${k}`]);
  const instagram = await id(`INSERT INTO conversations(account_id,user_id,contact_id,channel,instagram_account_id) VALUES($1,$2,$3,'instagram',$4) RETURNING id`, [A, adminA, contact, igAccount]);
  await q(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id,created_at)
    VALUES($1,$2,'customer','text','hi',$3,now() - $4::interval)`, [A, instagram, `mid.in.${k}`, opts.lastInstagram ?? '1 minute']);
  let whatsapp: string | null = null;
  if (opts.whatsapp !== false) {
    whatsapp = await id('INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id) VALUES($1,$2,$3,$4) RETURNING id', [A, adminA, contact, number]);
    await q("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text) VALUES($1,$2,'customer','text','hi')", [A, whatsapp]);
  }
  return { contact, instagram, whatsapp };
}
const order = (contact: string, conversation: string | null, status = 'new') => id(`INSERT INTO orders(account_id,source,contact_id,conversation_id,currency,subtotal_minor,status)
  VALUES($1,'manual',$2,$3,'INR',50000,$4) RETURNING id`, [A, contact, conversation, status]);
const link = (contact: string, conversation: string | null, orderId: string | null) => id(`INSERT INTO payment_links(account_id,provider,provider_link_id,reference_id,short_url,amount_minor,currency,contact_id,conversation_id,order_id,status,expires_at)
  VALUES($1,'razorpay',$2,$3,'https://rzp.io/i/x',50000,'INR',$4,$5,$6,'created',now() + interval '1 day') RETURNING id`, [A, `plink_I${seed}${++n}`, `in_ref${seed}${n}`, contact, conversation, orderId]);
const payment = (linkId: string | null, orderId: string | null) => id(`INSERT INTO customer_payments(account_id,source,provider_payment_id,payment_link_id,order_id,amount_minor,currency,status,settlement,captured_at)
  VALUES($1,'razorpay',$2,$3,$4,50000,'INR','captured','settled',now()) RETURNING id`, [A, `pay_I${seed}${++n}`, linkId, orderId]);
const eventOf = async (contact: string, type: string) =>
  id('SELECT id::text AS id FROM domain_events WHERE account_id=$1 AND contact_id=$2 AND type=$3 ORDER BY occurred_at DESC LIMIT 1', [A, contact, type]);
const run = (eventId: string, account = A) => withJobScope({ accountId: account, role: 'owner' as const }, () => handleEventDispatchJob(account, { eventId }));
const dispatch = async (contact: string, type: string) => { const event = await eventOf(contact, type); await run(event); return event; };
const runs = (contact: string) => q('SELECT flow_id, conversation_id, status, end_reason FROM flow_runs WHERE contact_id=$1 ORDER BY started_at', [contact]);
const hosts = () => sent.map((s) => s.host);
const IG = 'graph.instagram.com', WA = 'graph.facebook.com';

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('order and payment events start Instagram flows', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await q('SELECT current_database() AS name'))[0].name)) throw new Error('Requires an isolated test database');
    const app = await getPrisma().$queryRaw<{ name: string; role: string }[]>`SELECT current_database() AS name, current_user AS role`;
    if (!/test/i.test(app[0].name) || app[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    for (const [account, user] of [[A, adminA], [B, adminB]]) {
      await q("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1,$2,'Orders','test-only-hash')", [user, `${user}@example.invalid`]);
      await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Instagram orders',$2)", [account, user]);
      await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner')", [account, user]);
    }
    igAccount = await id(`INSERT INTO instagram_accounts(account_id,ig_user_id,username,access_token_enc,scopes,connected_by_user_id) VALUES($1,$2,'shop',$3,$4,$5) RETURNING id`,
      [A, `82${seed}`, encrypt('test-only-ig-token'), ['instagram_business_basic', 'instagram_business_manage_messages'], adminA]);
    await q("INSERT INTO whatsapp_config(id,account_id,user_id,phone_number_id,access_token,status,is_default) VALUES($1,$2,$3,$4,$5,'connected',true)",
      [number, A, adminA, `pn-o${seed}`, encrypt('test-only-wa-token')]);
    for (const trigger of ['order_created', 'payment_received', 'payment_failed', 'refund_completed'])
      for (const channel of ['instagram', 'whatsapp']) flows[`${channel}:${trigger}`] = await liveFlow(A, adminA, channel, trigger);
    // order.paid has a WhatsApp flow only. The other workspace listens too.
    flows['whatsapp:order_paid'] = await liveFlow(A, adminA, 'whatsapp', 'order_paid');
    flows.other = await liveFlow(B, adminB, 'instagram', 'order_created');
  });
  beforeEach(() => {
    sent = [];
    for (const [k, v] of Object.entries(ENV)) vi.stubEnv(k, v);
    vi.stubGlobal('fetch', vi.fn(fakeFetch));
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
  afterAll(async () => {
    if (owner) {
      await q('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM outbound_intents WHERE account_id=ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[adminA, adminB]]);
      await owner.end();
    }
    await disconnectDatabases();
  });

  it('starts the Instagram flow only, once, however often the job runs', async () => {
    const c = await customer();
    await order(c.contact, c.instagram);
    const event = await dispatch(c.contact, 'order.created');
    await run(event);
    expect(await runs(c.contact)).toEqual([{ flow_id: flows['instagram:order_created'], conversation_id: c.instagram, status: 'completed', end_reason: expect.anything() }]);
    expect(hosts()).toEqual([IG]);
    expect(sent[0].body).toContain('instagram order_created');
  });

  it('works for a buyer who has no WhatsApp chat', async () => {
    const c = await customer({ whatsapp: false });
    await order(c.contact, c.instagram);
    await dispatch(c.contact, 'order.created');
    expect((await runs(c.contact)).map((r) => r.conversation_id)).toEqual([c.instagram]);
  });

  it('two workers on one event start one flow on one channel', async () => {
    const c = await customer();
    await order(c.contact, c.instagram);
    const event = await eventOf(c.contact, 'order.created');
    await Promise.allSettled([run(event), run(event)]);
    expect(await runs(c.contact)).toHaveLength(1);
    expect(hosts()).toEqual([IG]);
  });

  it('starts nothing on either channel after an unclear first attempt', async () => {
    const c = await customer();
    await order(c.contact, c.instagram);
    const event = await eventOf(c.contact, 'order.created');
    await q("INSERT INTO outbound_intents(account_id,idempotency_key,status) VALUES($1,$2,'unknown')", [A, `${A}:domain-event:${event}:flows`]);
    await expect(run(event)).rejects.toMatchObject({ name: 'UncertainDispatchError' });
    expect(await runs(c.contact)).toEqual([]);
    expect(sent).toEqual([]);
  });

  it('stays on WhatsApp: no matching Instagram flow, a WhatsApp order, an order without a chat, a disconnected account', async () => {
    const noFlow = await customer();
    await order(noFlow.contact, noFlow.instagram, 'paid');
    await dispatch(noFlow.contact, 'order.paid');
    expect((await runs(noFlow.contact)).map((r) => r.flow_id)).toEqual([flows['whatsapp:order_paid']]);

    for (const chat of ['whatsapp', null] as const) {
      const c = await customer();
      await order(c.contact, chat && c[chat]);
      await dispatch(c.contact, 'order.created');
      expect((await runs(c.contact)).map((r) => [r.flow_id, r.conversation_id])).toEqual([[flows['whatsapp:order_created'], c.whatsapp]]);
    }

    const off = await customer();
    await order(off.contact, off.instagram);
    await q("UPDATE instagram_accounts SET status='token_invalid' WHERE id=$1", [igAccount]);
    try { await dispatch(off.contact, 'order.created'); } finally { await q("UPDATE instagram_accounts SET status='active' WHERE id=$1", [igAccount]); }
    expect((await runs(off.contact)).map((r) => r.conversation_id)).toEqual([off.whatsapp]);
    expect(new Set(hosts())).toEqual(new Set([WA]));
  });

  it('falls back to WhatsApp when the chat was deleted after the order', async () => {
    const c = await customer();
    const orderId = await order(c.contact, c.instagram);
    await q('DELETE FROM conversations WHERE id=$1', [c.instagram]);
    expect((await q('SELECT conversation_id FROM orders WHERE id=$1', [orderId]))[0].conversation_id).toBeNull();
    await dispatch(c.contact, 'order.created');
    expect((await runs(c.contact)).map((r) => r.conversation_id)).toEqual([c.whatsapp]);
  });

  it('sends nothing on either channel to a contact who unsubscribed on Instagram, sent STOP or is blocked', async () => {
    for (const column of ['instagram_opted_out_at', 'opted_out_at', 'blocked_at']) {
      const c = await customer();
      await order(c.contact, c.instagram);
      await q(`UPDATE contacts SET ${column}=now() WHERE id=$1`, [c.contact]);
      await dispatch(c.contact, 'order.created');
      expect(await runs(c.contact), column).toEqual([]);
    }
    expect(sent).toEqual([]);
  });

  it('ends the run without sending once the 24-hour window closed, and does not turn to WhatsApp', async () => {
    const c = await customer({ lastInstagram: '25 hours' });
    await order(c.contact, c.instagram);
    await dispatch(c.contact, 'order.created');
    expect(await runs(c.contact)).toEqual([{ flow_id: flows['instagram:order_created'], conversation_id: c.instagram, status: 'cancelled', end_reason: 'window_closed' }]);
    expect(sent).toEqual([]);
  });

  it('payment and refund events find the chat through the order or the payment link', async () => {
    // Through the order, then (no order) through the link.
    for (const viaOrder of [true, false]) {
      const c = await customer();
      const orderId = viaOrder ? await order(c.contact, c.instagram) : null;
      const linkId = await link(c.contact, viaOrder ? null : c.instagram, orderId);
      await withTenant({ accountId: A, role: 'owner' }, (tx) => tx.$queryRaw`SELECT emit_domain_event(${A}::uuid,'payment.failed','payment_link',${linkId}::uuid,${c.contact}::uuid,
        ${JSON.stringify({ payment_link_id: linkId, order_id: orderId, conversation_id: viaOrder ? null : c.instagram })}::jsonb,${`payment-link:${linkId}:failed`})::text`, getWorkerPrisma());
      await dispatch(c.contact, 'payment.failed');
      const paymentId = await payment(linkId, orderId);
      await dispatch(c.contact, 'payment.received');
      await q(`INSERT INTO customer_refunds(account_id,payment_id,order_id,source,provider_refund_id,amount_minor,currency,reason_code,status)
        VALUES($1,$2,$3,'bodhinox',$4,10000,'INR','other','processed')`, [A, paymentId, orderId, `rfnd_I${seed}${++n}`]);
      await dispatch(c.contact, 'refund.completed');
      expect((await runs(c.contact)).map((r) => [r.flow_id, r.conversation_id]), String(viaOrder)).toEqual(
        ['payment_failed', 'payment_received', 'refund_completed'].map((t) => [flows[`instagram:${t}`], c.instagram]));
    }
    expect(new Set(hosts())).toEqual(new Set([IG]));
  });

  it('never uses the chat of another contact', async () => {
    const c = await customer(), other = await customer();
    await order(c.contact, other.instagram);
    await dispatch(c.contact, 'order.created');
    expect((await runs(c.contact)).map((r) => r.conversation_id)).toEqual([c.whatsapp]);
    expect(await runs(other.contact)).toEqual([]);
  });

  it('another workspace never starts a flow for the event', async () => {
    const c = await customer();
    await order(c.contact, c.instagram);
    const event = await eventOf(c.contact, 'order.created');
    await run(event, B);
    expect(await runs(c.contact)).toEqual([]);
    await run(event);
    expect(await q('SELECT 1 FROM flow_runs WHERE flow_id=$1', [flows.other])).toEqual([]);
  });

  it('switched off, the order starts the WhatsApp flow as before and an Instagram-only buyer gets nothing', async () => {
    vi.stubEnv('INSTAGRAM_ORDER_FLOWS_ENABLED', '');
    const both = await customer(), only = await customer({ whatsapp: false });
    for (const c of [both, only]) {
      await order(c.contact, c.instagram);
      await dispatch(c.contact, 'order.created');
    }
    expect((await runs(both.contact)).map((r) => [r.flow_id, r.conversation_id])).toEqual([[flows['whatsapp:order_created'], both.whatsapp]]);
    expect(await runs(only.contact)).toEqual([]);
  });

  it('an Instagram flow with an order trigger can be set live only while the switch is on', async () => {
    const flow = await id(`INSERT INTO flows(account_id,user_id,name,trigger_type,channel_scope,entry_node_id) VALUES($1,$2,'Shipped','order_shipped','instagram','start') RETURNING id`, [A, adminA]);
    for (const [key, type, cfg] of [['start', 'start', { next_node_key: 'say' }], ['say', 'send_message', { text: 'On its way', next_node_key: 'done' }], ['done', 'end', {}]])
      await q('INSERT INTO flow_nodes(account_id,flow_id,node_key,node_type,config) VALUES($1,$2,$3,$4,$5)', [A, flow, key, type, JSON.stringify(cfg)]);
    const publish = () => withTenant({ accountId: A, userId: adminA, role: 'owner' }, (tx) => publishFlow(tx, { accountId: A, flowId: flow, userId: adminA } as Parameters<typeof publishFlow>[1]));
    vi.stubEnv('INSTAGRAM_ORDER_FLOWS_ENABLED', 'false');
    await expect(publish()).rejects.toMatchObject({ code: 'invalid', status: 422 });
    vi.stubEnv('INSTAGRAM_ORDER_FLOWS_ENABLED', 'true');
    await publish();
    expect((await q('SELECT status FROM flows WHERE id=$1', [flow]))[0].status).toBe('active');
  });
});
