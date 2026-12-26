// Backlog 339 on PostgreSQL: an order or payment event starts the Instagram flow in the Instagram chat of its order, or the
// WhatsApp flow as before, and never both. Meta is the only fake: orders, the event triggers, the dispatch job, its intents,
// the engine, the 24-hour window, publishing and RLS are real.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { requestChatDelete } from '@/lib/inbox/chat-delete-job';
import { createManualOrder, parseManualOrder } from '@/lib/commerce/manual-orders';
import { mergeContacts } from '@/lib/contacts/merge';
import { handleEventDispatchJob } from '@/lib/events/dispatch';
import { withJobScope } from '@/lib/jobs/scope';
import { resolveNeedsReview } from '@/lib/needs-review/review';
import { encrypt } from '@/lib/whatsapp/encryption';
import { publishFlow } from './versions';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;
process.env.ENCRYPTION_KEY ??= 'a'.repeat(64);

const A = randomUUID(), B = randomUUID(), adminA = randomUUID(), adminB = randomUUID(), number = randomUUID(), variant = randomUUID();
const staff = { accountId: A, userId: adminA, role: 'owner' as const };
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
  VALUES($1,'storefront',$2,$3,'INR',50000,$4) RETURNING id`, [A, contact, conversation, status]);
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
    const product = await id("INSERT INTO shop_products(account_id,name,status,content_reviewed_at) VALUES($1,'Face oil','published',now()) RETURNING id", [A]);
    await q("INSERT INTO commerce_settings(account_id,currency,prices_include_tax,default_tax_rate_bps) VALUES($1,'INR',true,1800)", [A]);
    await q("INSERT INTO shop_variants(id,account_id,product_id,sku,price_minor) VALUES($1,$2,$3,'OIL-15',129900)", [variant, A, product]);
    await q('INSERT INTO inventory_levels(account_id,variant_id,on_hand) VALUES($1,$2,50)', [A, variant]);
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

  it('starts nothing in a chat that waits to be deleted', async () => {
    const leave = (chat: string | null) => requestChatDelete({ accountId: A, userId: adminA, role: 'owner' }, chat!, 'delete');
    // The Instagram chat goes: WhatsApp, as for a deleted one.
    const c = await customer();
    await order(c.contact, c.instagram);
    await leave(c.instagram);
    await dispatch(c.contact, 'order.created');
    expect((await runs(c.contact)).map((r) => r.conversation_id)).toEqual([c.whatsapp]);
    // Both go: a failed payment (backlog 348) starts nothing at all.
    const both = await customer();
    const linkId = await link(both.contact, both.instagram, null);
    await leave(both.instagram);
    await leave(both.whatsapp);
    const event = await id(`INSERT INTO domain_events(account_id,type,subject_kind,subject_id,contact_id,data,dedupe_key)
      VALUES($1,'payment.failed','payment_link',$2::uuid,$3,jsonb_build_object('payment_link_id',$2::text),$4) RETURNING id::text AS id`, [A, linkId, both.contact, `leaving:${linkId}`]);
    sent = [];
    await run(event);
    expect(await runs(both.contact)).toEqual([]);
    expect(sent).toEqual([]);
  });

  it('sends nothing on either channel to a contact who sent STOP or is blocked', async () => {
    for (const column of ['opted_out_at', 'blocked_at']) {
      const c = await customer();
      await order(c.contact, c.instagram);
      await q(`UPDATE contacts SET ${column}=now() WHERE id=$1`, [c.contact]);
      await dispatch(c.contact, 'order.created');
      expect(await runs(c.contact), column).toEqual([]);
    }
    expect(sent).toEqual([]);
  });

  it('uses WhatsApp when the 24-hour window is closed or the contact unsubscribed on Instagram, and nothing without a WhatsApp chat', async () => {
    const closed = await customer({ lastInstagram: '25 hours' }), left = await customer(), only = await customer({ lastInstagram: '25 hours', whatsapp: false });
    await q('UPDATE contacts SET instagram_opted_out_at=now() WHERE id=$1', [left.contact]);
    for (const c of [closed, left, only]) {
      await order(c.contact, c.instagram);
      await dispatch(c.contact, 'order.created');
    }
    for (const c of [closed, left])
      expect((await runs(c.contact)).map((r) => [r.flow_id, r.conversation_id])).toEqual([[flows['whatsapp:order_created'], c.whatsapp]]);
    expect(await runs(only.contact)).toEqual([]);
    expect(hosts()).toEqual([WA, WA]);
  });

  it('starts nothing on either channel while a person took over the Instagram chat or another flow runs in it', async () => {
    const taken = await customer(), busy = await customer();
    await q('UPDATE conversations SET bot_paused=true WHERE id=$1', [taken.instagram]);
    await q(`INSERT INTO flow_runs(account_id,flow_id,user_id,contact_id,conversation_id,status,current_node_key) VALUES($1,$2,$3,$4,$5,'active','start')`,
      [A, flows['instagram:payment_received'], adminA, busy.contact, busy.instagram]);
    for (const c of [taken, busy]) {
      await order(c.contact, c.instagram);
      await dispatch(c.contact, 'order.created');
    }
    expect(await runs(taken.contact)).toEqual([]);
    expect(await runs(busy.contact)).toHaveLength(1);
    expect(sent).toEqual([]);
  });

  it('a payment event follows the chat its link was sent in, not the chat of the order', async () => {
    for (const [linkChat, orderChat, flow] of [['whatsapp', 'instagram', 'whatsapp'], ['instagram', 'whatsapp', 'instagram']] as const) {
      const c = await customer();
      const orderId = await order(c.contact, c[orderChat]);
      await payment(await link(c.contact, c[linkChat], orderId), orderId);
      await dispatch(c.contact, 'payment.received');
      expect((await runs(c.contact)).map((r) => [r.flow_id, r.conversation_id]), linkChat).toEqual([[flows[`${flow}:payment_received`], c[linkChat]]]);
    }
  });

  it('a flow on both channels runs in the Instagram chat', async () => {
    const both = await liveFlow(A, adminA, 'any', 'order_returned');
    const c = await customer();
    const orderId = await order(c.contact, c.instagram);
    const event = (await withTenant({ accountId: A, role: 'owner' }, (tx) => tx.$queryRaw<{ id: string }[]>`SELECT event_id::text AS id FROM emit_domain_event(${A}::uuid,
      'order.returned','order_return',${randomUUID()}::uuid,${c.contact}::uuid,${JSON.stringify({ order_id: orderId })}::jsonb,NULL)`, getWorkerPrisma()))[0].id;
    await run(event);
    expect((await runs(c.contact)).map((r) => [r.flow_id, r.conversation_id])).toEqual([[both, c.instagram]]);
  });

  it('follows the order to the contact its buyer was merged into', async () => {
    const buyer = await customer({ whatsapp: false });
    // Known from Instagram only: no phone number.
    await q("UPDATE contacts SET phone='' WHERE id=$1", [buyer.contact]);
    const keep = await id('INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,$3,$4) RETURNING id', [A, adminA, 'Asha', `+9196${`${seed}${++n}`.padStart(10, '0').slice(-10)}`]);
    await order(buyer.contact, buyer.instagram);
    const event = await eventOf(buyer.contact, 'order.created');
    await mergeContacts(staff, keep, buyer.contact);
    await run(event);
    expect((await runs(keep)).map((r) => [r.flow_id, r.conversation_id])).toEqual([[flows['instagram:order_created'], buyer.instagram]]);
  });

  describe('Send again in Needs review', () => {
    const intent = async (event: string) => (await q('SELECT id, status, result FROM outbound_intents WHERE idempotency_key=$1', [`${A}:domain-event:${event}:flows`]))[0];
    /** Clears the event's unclear intent as an admin does, and runs its job again. */
    const sendAgain = async (event: string) => {
      const row = await intent(event);
      await q("UPDATE outbound_intents SET status='unknown' WHERE id=$1", [row.id]);
      await resolveNeedsReview(staff, row.id, 'send_again');
      await run(event);
    };
    /** The flow starts, but the worker cannot record it: the intent stays unclear. */
    const unclear = async (event: string) => {
      await q(`CREATE FUNCTION test_339_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
        IF NEW.status='accepted' AND NEW.idempotency_key LIKE '%${event}:flows' THEN RAISE EXCEPTION 'lost'; END IF; RETURN NEW; END $$`);
      await q('CREATE TRIGGER test_339_fail BEFORE UPDATE ON outbound_intents FOR EACH ROW EXECUTE FUNCTION test_339_fail()');
      try { await expect(run(event)).rejects.toMatchObject({ name: 'UncertainDispatchError' }); } finally {
        await q('DROP TRIGGER test_339_fail ON outbound_intents');
        await q('DROP FUNCTION test_339_fail()');
      }
    };

    it('keeps Instagram once it was chosen, also after the window closed or the switch was turned off', async () => {
      const c = await customer();
      await order(c.contact, c.instagram);
      const event = await eventOf(c.contact, 'order.created');
      await unclear(event);
      expect(await intent(event)).toMatchObject({ status: 'unknown', result: { channel: 'instagram' } });
      vi.stubEnv('INSTAGRAM_ORDER_FLOWS_ENABLED', '');
      await sendAgain(event);
      vi.stubEnv('INSTAGRAM_ORDER_FLOWS_ENABLED', 'true');
      await q("UPDATE messages SET created_at=now() - interval '25 hours' WHERE conversation_id=$1", [c.instagram]);
      await sendAgain(event);
      expect((await runs(c.contact)).map((r) => r.conversation_id)).toEqual([c.instagram]);
      expect(hosts()).toEqual([IG]);
    });

    it('keeps WhatsApp when the first attempt ran with the switch off', async () => {
      const c = await customer();
      await order(c.contact, c.instagram);
      const event = await eventOf(c.contact, 'order.created');
      vi.stubEnv('INSTAGRAM_ORDER_FLOWS_ENABLED', '');
      await run(event);
      vi.stubEnv('INSTAGRAM_ORDER_FLOWS_ENABLED', 'true');
      await run(event);
      await sendAgain(event);
      expect(new Set((await runs(c.contact)).map((r) => r.conversation_id))).toEqual(new Set([c.whatsapp]));
      expect(new Set(hosts())).toEqual(new Set([WA]));
    });
  });

  describe('manual orders', () => {
    const make = (contact: string, chat?: string | null) => createManualOrder(staff, parseManualOrder({ contact_id: contact, client_request_id: randomUUID(),
      lines: [{ variant_id: variant, qty: 1 }], ...(chat ? { conversation_id: chat } : {}) }));
    const stored = async (orderId: string) => (await q('SELECT conversation_id FROM orders WHERE id=$1', [orderId]))[0].conversation_id;
    /** Instagram is the customer's latest chat. */
    const newerOnInstagram = async () => {
      const c = await customer();
      await q("UPDATE conversations SET last_message_at=now() - CASE WHEN channel='instagram' THEN interval '0' ELSE interval '1 hour' END WHERE contact_id=$1", [c.contact]);
      return c;
    };

    it('follow the chat they were made in, whichever chat is newer', async () => {
      for (const chat of ['whatsapp', 'instagram'] as const) {
        const c = await newerOnInstagram();
        const { orderId } = await make(c.contact, c[chat]);
        expect(await stored(orderId)).toBe(c[chat]);
        await dispatch(c.contact, 'order.created');
        expect((await runs(c.contact)).map((r) => [r.flow_id, r.conversation_id])).toEqual([[flows[`${chat}:order_created`], c[chat]]]);
      }
    });

    it('made elsewhere keep the latest chat but stay on WhatsApp, also for the payment of their link', async () => {
      const c = await newerOnInstagram();
      const { orderId } = await make(c.contact);
      expect(await stored(orderId)).toBe(c.instagram);
      await dispatch(c.contact, 'order.created');
      await payment(await link(c.contact, c.instagram, orderId), orderId);
      await dispatch(c.contact, 'payment.received');
      expect((await runs(c.contact)).map((r) => r.conversation_id)).toEqual([c.whatsapp, c.whatsapp]);
    });

    it('refuse a chat of another customer or one hidden from the member, and ignore the chat while the switch is off', async () => {
      const c = await newerOnInstagram(), other = await customer();
      await expect(make(c.contact, other.instagram)).rejects.toMatchObject({ code: 'contact_not_found', status: 404 });
      await expect(make(c.contact, randomUUID())).rejects.toMatchObject({ code: 'contact_not_found' });
      const agent = randomUUID();
      await q("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1,$2,'Agent','test-only-hash')", [agent, `${agent}@example.invalid`]);
      try {
        await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'agent')", [A, agent]);
        // A scope without grants: this member sees no chat.
        await q('INSERT INTO member_channel_scopes(account_id,user_id) VALUES($1,$2)', [A, agent]);
        await expect(createManualOrder({ accountId: A, userId: agent, role: 'agent' }, parseManualOrder({ contact_id: c.contact, client_request_id: randomUUID(),
          lines: [{ variant_id: variant, qty: 1 }], conversation_id: c.instagram }))).rejects.toMatchObject({ code: 'contact_not_found' });
      } finally { await q('DELETE FROM auth_users WHERE id=$1', [agent]); }
      vi.stubEnv('INSTAGRAM_ORDER_FLOWS_ENABLED', '');
      const { orderId } = await make(c.contact, c.whatsapp);
      expect(await stored(orderId)).toBe(c.instagram);
      expect((await q("SELECT detail FROM order_events WHERE order_id=$1 AND kind='manual_created'", [orderId]))).toEqual([{ detail: null }]);
    });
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
