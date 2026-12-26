// Backlog 329 a on PostgreSQL: a copy of a Shopify starter, from the store's webhook to the tapped button. Meta is the only
// fake: the webhook, the order, its events, the dispatch job, publishing, the engine and RLS are real.
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { fixtureDatabaseUrls } from '@/test/tenancy/fixtures';

const db = fixtureDatabaseUrls();
if (db) {
  process.env.DATABASE_URL = db.app;
  process.env.WORKER_DATABASE_URL = db.worker;
}
process.env.ENCRYPTION_KEY ??= 'a'.repeat(64);

import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { handleCommerceEventJob } from '@/lib/commerce/event-rules';
import { handleEventDispatchJob } from '@/lib/events/dispatch';
import { requestChatDelete } from '@/lib/inbox/chat-delete-job';
import { listShopifyFlowEvents } from '@/lib/integrations/shopify/rules';
import { saveShopifyStore } from '@/lib/integrations/shopify/store';
import { processShopifyWebhook } from '@/lib/integrations/shopify/webhooks';
import { withJobScope } from '@/lib/jobs/scope';
import { encrypt } from '@/lib/whatsapp/encryption';
import { readWorkspaceCapabilities } from './capabilities';
import { dispatchInboundToFlows } from './engine';
import { getFlowTemplate } from './templates';
import { publishFlow } from './versions';

const A = randomUUID(), user = randomUUID(), number = randomUUID();
const staff = { accountId: A, userId: user, role: 'owner' as const };
const seed = String(Date.now()).slice(-8);
const shop = `flows-${seed}.myshopify.com`;
let owner: pg.Client;
let hook = 0, last = Number(`${seed}00`);
let sent: Record<string, unknown>[] = [];
const flows: Record<string, string> = {};

const q = async (sql: string, args: unknown[] = []) => (await owner.query(sql, args)).rows;
const phoneOf = (id: number) => `+9197${String(id).slice(-8)}`;

/** A clone as POST /api/flows writes it. */
async function clone(slug: string): Promise<string> {
  const t = getFlowTemplate(slug)!;
  const id = (await q(`INSERT INTO flows(account_id,user_id,name,trigger_type,trigger_config,channel_scope,entry_node_id,fallback_policy) VALUES($1,$2,$3,$4,$5,'whatsapp',$6,$7) RETURNING id`,
    [A, user, t.name, t.trigger_type, JSON.stringify(t.trigger_config), t.entry_node_id, JSON.stringify(t.fallback_policy)]))[0].id as string;
  for (const n of t.nodes) await q('INSERT INTO flow_nodes(account_id,flow_id,node_key,node_type,config) VALUES($1,$2,$3,$4,$5)', [A, id, n.node_key, n.node_type, JSON.stringify(n.config)]);
  return id;
}
const publish = (flowId: string) => withTenant(staff, (tx) => publishFlow(tx, { accountId: A, flowId, userId: user, caps: {} }));

/** A customer of the shop, with a WhatsApp chat unless told otherwise. The last message is older than 24 hours. */
async function customer(chat = true) {
  const id = ++last;
  const contact = (await q("INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,'Asha',$3) RETURNING id", [A, user, phoneOf(id)]))[0].id as string;
  const conversation = chat ? (await q('INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id) VALUES($1,$2,$3,$4) RETURNING id', [A, user, contact, number]))[0].id as string : '';
  if (chat) await q("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,created_at) VALUES($1,$2,'customer','text','hi',now()-interval '3 days')", [A, conversation]);
  return { id, contact, conversation };
}
const webhook = (topic: string, id: number, over: Record<string, unknown> = {}, webhookId = `flows-${seed}-${++hook}`) => processShopifyWebhook({ topic, shop, webhookId, body: {
  id, name: `#${id}`, currency: 'INR', total_price: '500.00', financial_status: 'pending', phone: phoneOf(id), customer: { id: id * 10, first_name: 'Asha' },
  line_items: [{ title: 'Neem soap', quantity: 2, price: '250.00' }], updated_at: new Date().toISOString(), ...over } });
const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
/** Runs the dispatch job of every event of this contact, oldest first ("created" before the others of one webhook), and closes it as the worker does. */
async function dispatch(contact: string, times = 1) {
  const events = await q('SELECT id::text AS id FROM domain_events WHERE account_id=$1 AND contact_id=$2 ORDER BY occurred_at, type, id', [A, contact]);
  for (let i = 0; i < times; i++) for (const { id } of events) {
    await runEvent(id);
    await q("UPDATE jobs SET status='done' WHERE dedupe_key=$1", [`domain-event:${id}`]);
  }
}
const runEvent = (eventId: string) => withJobScope({ accountId: A, role: 'owner' as const }, () => handleEventDispatchJob(A, { eventId }));
const runs = (contact: string) => q('SELECT flow_id, status FROM flow_runs WHERE contact_id=$1 ORDER BY started_at', [contact]);
const tap = (c: { contact: string; conversation: string }, reply_id: string, reply_title: string) => withJobScope({ accountId: A, role: 'owner' as const }, () => dispatchInboundToFlows({ accountId: A, userId: user, contactId: c.contact,
  conversationId: c.conversation, message: { kind: 'interactive_reply', reply_id, reply_title, meta_message_id: `wamid.in.${randomUUID()}` }, isFirstInboundMessage: false }));

describe.skipIf(!db)('Shopify order starters on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: db!.owner });
    await owner.connect();
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1,$2,'Shop','test-only-hash')", [user, `${user}@example.invalid`]);
    await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Shopify flows',$2)", [A, user]);
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner')", [A, user]);
    await q("INSERT INTO whatsapp_config(id,account_id,user_id,phone_number_id,access_token,status,is_default) VALUES($1,$2,$3,$4,$5,'connected',true)",
      [number, A, user, `pn-s${seed}`, encrypt('test-only-wa-token')]);
    await q("INSERT INTO message_templates(account_id,user_id,name,language,category,status,body_text,buttons) VALUES($1,$2,'order_update','en_US','Utility','APPROVED','News about your order.',$3)",
      [A, user, JSON.stringify([{ type: 'QUICK_REPLY', text: 'Where is my order' }, { type: 'QUICK_REPLY', text: 'Talk to us' }])]);
    await withTenant(staff, (tx) => saveShopifyStore(tx, A, { shop, accessToken: 'test-only', scopes: ['read_orders'] }));
  });
  beforeEach(() => {
    sent = [];
    for (const name of ['SHOPIFY_STARTER_FLOWS_ENABLED', 'EXTERNAL_ORDERS_ENABLED', 'NEXT_PUBLIC_EXTERNAL_ORDERS_ENABLED']) vi.stubEnv(name, 'true');
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.hostname !== 'graph.facebook.com') throw new Error(`unexpected request to ${url.hostname}`);
      sent.push(JSON.parse(String(init?.body ?? '{}')));
      return Response.json({ messages: [{ id: `wamid.${randomUUID()}` }] });
    }));
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
  afterAll(async () => {
    if (owner) {
      await q('DELETE FROM jobs WHERE tenant_id=$1', [A]);
      await q('DELETE FROM webhook_receipts WHERE dedupe_key LIKE $1', [`shopify:flows-${seed}-%`]);
      await q('DELETE FROM accounts WHERE id=$1', [A]);
      await q('DELETE FROM auth_users WHERE id=$1', [user]);
      await owner.end();
    }
    await disconnectDatabases();
  });

  it('is refused at publishing until a template is picked', async () => {
    for (const event of ['created', 'paid', 'shipped']) {
      const id = flows[event] = await clone(`shopify_order_${event}`);
      await expect(publish(id)).rejects.toMatchObject({ code: 'invalid', status: 422 });
      await q(`UPDATE flow_nodes SET config = config || '{"template_name":"order_update","language":"en_US"}' WHERE flow_id=$1 AND node_key='order_template'`, [id]);
      await publish(id);
    }
    expect((await withTenant(staff, (tx) => listShopifyFlowEvents(tx, A))).sort()).toEqual(['order_created', 'order_fulfilled', 'order_paid']);
  });

  it('a new Shopify order sends the template once, however often the delivery and the job come', async () => {
    const c = await customer();
    expect(await webhook('orders/create', c.id, {}, `flows-${seed}-same`)).toBe('recorded');
    expect(await webhook('orders/create', c.id, {}, `flows-${seed}-same`)).toBe('duplicate');
    await webhook('orders/updated', c.id);
    await dispatch(c.contact, 2);
    expect(await runs(c.contact)).toEqual([{ flow_id: flows.created, status: 'active' }]);
    // Outside the 24-hour window: a template and nothing else, its buttons carrying the ids the flow routes by.
    expect(sent.map((m) => m.type)).toEqual(['template']);
    expect(JSON.stringify(sent[0])).toContain('"payload":"tpl_1"');
  });

  it('"Where is my order" answers with the order number, "Talk to us" hands over', async () => {
    const [asks, talks] = [await customer(), await customer()];
    for (const c of [asks, talks]) { await webhook('orders/create', c.id); await dispatch(c.contact); }
    sent = [];
    await tap(asks, 'tpl_1', 'Where is my order');
    expect(sent).toHaveLength(1);
    expect(JSON.stringify(sent[0])).toContain(`has received your order #${asks.id}.`);
    expect(await runs(asks.contact)).toEqual([{ flow_id: flows.created, status: 'completed' }]);
    sent = [];
    await tap(talks, 'tpl_2', 'Talk to us');
    expect(await runs(talks.contact)).toEqual([{ flow_id: flows.created, status: 'handed_off' }]);
  });

  it('paid and shipped start their own flow; while one waits for a tap the next does not start', async () => {
    const c = await customer();
    await webhook('orders/create', c.id);
    await dispatch(c.contact);
    await webhook('orders/paid', c.id, { financial_status: 'paid' });
    await dispatch(c.contact);
    expect((await runs(c.contact)).map((r) => r.flow_id)).toEqual([flows.created]);
    await tap(c, 'tpl_1', 'Where is my order');
    await webhook('orders/fulfilled', c.id, { financial_status: 'paid', fulfillment_status: 'fulfilled' });
    await dispatch(c.contact);
    expect((await runs(c.contact)).map((r) => r.flow_id)).toEqual([flows.created, flows.shipped]);
  });

  it('never starts for a WooCommerce or a Bodhinox order', async () => {
    for (const source of ['woocommerce', 'manual', 'storefront', 'whatsapp']) {
      const c = await customer();
      await q(`INSERT INTO orders(account_id,source,contact_id,currency,subtotal_minor,status,external_id,external_store_id) VALUES($1,$2,$3,'INR',50000,'new',$4,$5)`,
        [A, source, c.contact, source === 'woocommerce' ? `${randomUUID()}:${c.id}` : null, source === 'woocommerce' ? randomUUID() : null]);
      await dispatch(c.contact);
      expect(await runs(c.contact), source).toEqual([]);
    }
    expect(sent).toEqual([]);
  });

  it('starts nothing without a chat, in a deleted one or in one that waits to be deleted', async () => {
    const [none, gone, leaving] = [await customer(false), await customer(), await customer()];
    for (const c of [none, gone, leaving]) await webhook('orders/create', c.id);
    await q('DELETE FROM conversations WHERE id=$1', [gone.conversation]);
    await requestChatDelete(staff, leaving.conversation, 'delete');
    for (const c of [none, gone, leaving]) { await dispatch(c.contact); expect(await runs(c.contact)).toEqual([]); }
    expect(sent).toEqual([]);
  });

  it('keeps running, and tells the builder nothing, with the starter switch off', async () => {
    await q(`INSERT INTO commerce_event_rules(account_id,source,event,enabled,template_name,delay_minutes,variable_map)
      VALUES($1,'shopify','order_fulfilled',true,'order_update',0,'{}'),($1,'shopify','order_paid',false,'order_update',0,'{}')`, [A]);
    const caps = () => withTenant({ accountId: A, role: 'owner' }, (tx) => readWorkspaceCapabilities(tx, A), getWorkerPrisma());
    expect((await caps()).shopifyMessages).toEqual(['order_fulfilled']);
    // Another workspace reads neither, also when it names this one.
    const stranger = await withTenant({ accountId: randomUUID(), role: 'owner' }, async (tx) => [(await readWorkspaceCapabilities(tx, A)).shopifyMessages, await listShopifyFlowEvents(tx, A)], getWorkerPrisma());
    expect(stranger).toEqual([[], []]);
    vi.stubEnv('SHOPIFY_STARTER_FLOWS_ENABLED', '');
    expect(getFlowTemplate('shopify_order_created')).toBeNull();
    expect(await caps()).not.toHaveProperty('shopifyMessages');
    const c = await customer();
    await webhook('orders/create', c.id);
    await dispatch(c.contact);
    expect(await runs(c.contact)).toEqual([{ flow_id: flows.created, status: 'active' }]);
  });

  it('today a message in Settings and a flow on the same event both send, which the warnings say', async () => {
    const c = await customer();
    await webhook('orders/fulfilled', c.id, { financial_status: 'paid', fulfillment_status: 'fulfilled' });
    const [job] = await q("SELECT count(*)::int AS n FROM jobs j JOIN commerce_events e ON e.id::text=j.payload->>'eventId' WHERE j.type='commerce.event_send' AND e.contact_id=$1", [c.contact]);
    expect(job.n).toBe(1);
    await dispatch(c.contact);
    // First seen when it shipped: neither "received" nor "paid" is news.
    expect((await runs(c.contact)).map((r) => r.flow_id)).toEqual([flows.shipped]);
  });

  it('an order first seen late starts no outdated flow', async () => {
    const cancelled = await customer(), placed = await customer(), paid = await customer();
    await webhook('orders/cancelled', cancelled.id, { cancelled_at: ago(0) });
    await webhook('orders/updated', placed.id, { created_at: ago(30) });
    await webhook('orders/updated', paid.id, { created_at: ago(60), processed_at: ago(60), financial_status: 'paid' });
    for (const c of [cancelled, placed, paid]) { await dispatch(c.contact); expect(await runs(c.contact)).toEqual([]); }
    expect(sent).toEqual([]);
    // The old paid order then ships: that is news.
    await webhook('orders/fulfilled', paid.id, { created_at: ago(60), processed_at: ago(60), financial_status: 'paid', fulfillment_status: 'fulfilled' });
    await dispatch(paid.contact);
    expect((await runs(paid.contact)).map((r) => r.flow_id)).toEqual([flows.shipped]);
  });

  it('of a new prepaid order "received" always comes first, also when the job of "paid" runs first', async () => {
    const c = await customer();
    await webhook('orders/create', c.id, { financial_status: 'paid', processed_at: ago(0) });
    const events = await q('SELECT id::text AS id, type FROM domain_events WHERE account_id=$1 AND contact_id=$2', [A, c.contact]);
    expect(events.map((e) => e.type).sort()).toEqual(['order.created', 'order.paid']);
    await expect(runEvent(events.find((e) => e.type === 'order.paid')!.id)).rejects.toMatchObject({ name: 'LaneBusyError' });
    expect(await runs(c.contact)).toEqual([]);
    await dispatch(c.contact);
    expect((await runs(c.contact)).map((r) => r.flow_id)).toEqual([flows.created]);
  });

  it('leaves typed text to the rules and the AI, and still answers the buttons after it', async () => {
    const c = await customer();
    await webhook('orders/create', c.id);
    await dispatch(c.contact);
    sent = [];
    for (let i = 0; i < 4; i++) {
      const said = await withJobScope({ accountId: A, role: 'owner' as const }, () => dispatchInboundToFlows({ accountId: A, userId: user, contactId: c.contact, conversationId: c.conversation,
        message: { kind: 'text', text: 'do you ship to Pune?', meta_message_id: `wamid.in.${randomUUID()}` }, isFirstInboundMessage: false }));
      expect(said.consumed).toBe(false);
    }
    expect(sent).toEqual([]);
    await tap(c, 'tpl_1', 'Where is my order');
    expect(JSON.stringify(sent)).toContain(`#${c.id}`);
    expect(await runs(c.contact)).toEqual([{ flow_id: flows.created, status: 'completed' }]);
  });

  it('a marketing template goes to no buyer who said no in the store, nor to one this order created without an answer', async () => {
    await q("UPDATE message_templates SET category='Marketing' WHERE account_id=$1", [A]);
    try {
      const says = (state: string) => ({ id: 1, sms_marketing_consent: { state, consent_updated_at: ago(1) } });
      const [no, yes, strict, unknown, made] = [await customer(), await customer(), await customer(), await customer(), await customer()];
      await webhook('orders/create', no.id, { customer: says('unsubscribed') });
      await webhook('orders/create', yes.id, { customer: says('subscribed') });
      // The store setting "only customers who said yes" (on by default) keeps no answer as a no.
      await webhook('orders/create', strict.id);
      await q('UPDATE shopify_stores SET marketing_opt_in_only=false WHERE account_id=$1', [A]);
      await webhook('orders/create', unknown.id);
      await webhook('orders/create', made.id);
      await q("UPDATE commerce_events SET created_contact_id=contact_id WHERE account_id=$1 AND contact_id=$2", [A, made.contact]);
      const sends = async (c: { contact: string }) => { sent = []; await dispatch(c.contact); return sent.length; };
      expect([await sends(no), await sends(yes), await sends(strict), await sends(unknown), await sends(made)]).toEqual([0, 1, 0, 1, 0]);
      const [run] = await q('SELECT id, status, end_reason FROM flow_runs WHERE contact_id=$1', [no.contact]);
      expect(run).toMatchObject({ status: 'cancelled', end_reason: 'no_marketing_consent' });
      expect(await q("SELECT payload->>'detail' AS detail FROM flow_run_events WHERE flow_run_id=$1 AND payload->>'reason'='template_suppressed'", [run.id])).toEqual([{ detail: 'no_marketing_consent' }]);
      // The same buyer still gets a notice.
      await q("UPDATE message_templates SET category='Utility' WHERE account_id=$1", [A]);
      await webhook('orders/fulfilled', no.id, { customer: says('unsubscribed'), fulfillment_status: 'fulfilled' });
      expect(await sends(no)).toBe(1);
    } finally {
      await q('UPDATE shopify_stores SET marketing_opt_in_only=true WHERE account_id=$1', [A]);
      await q("UPDATE message_templates SET category='Utility' WHERE account_id=$1", [A]);
    }
  });

  it('the message of the Shopify settings is not sent into a chat that waits to be deleted either', async () => {
    const c = await customer();
    await webhook('orders/fulfilled', c.id, { fulfillment_status: 'fulfilled' });
    await requestChatDelete(staff, c.conversation, 'delete');
    const [event] = await q("SELECT id::text AS id FROM commerce_events WHERE account_id=$1 AND contact_id=$2", [A, c.contact]);
    await withJobScope({ accountId: A, role: 'owner' as const }, () => handleCommerceEventJob(A, { eventId: event.id }, randomUUID()));
    expect(await q('SELECT status, reason FROM commerce_events WHERE id=$1', [event.id])).toEqual([{ status: 'skipped', reason: 'bot_paused' }]);
    expect(sent).toEqual([]);
  });

  it('a rule, and a flow that a rule or another flow starts, send no marketing template to a buyer who said no either', async () => {
    await q("UPDATE flows SET status='archived' WHERE account_id=$1", [A]);
    await q("INSERT INTO message_templates(account_id,user_id,name,language,category,status,body_text) VALUES($1,$2,'promo','en_US','Marketing','APPROVED','New soaps are in.')", [A, user]);
    const live = async (trigger: string, config: object, nodes: object[]) => {
      const id = (await q("INSERT INTO flows(account_id,user_id,name,trigger_type,trigger_config,channel_scope,entry_node_id) VALUES($1,$2,'Offer',$3,$4,'whatsapp','start') RETURNING id", [A, user, trigger, JSON.stringify(config)]))[0].id as string;
      const [version] = await q(`INSERT INTO flow_versions(account_id,flow_id,version,trigger_type,trigger_config,entry_node_id,fallback_policy,channel_scope,nodes,published_by)
        VALUES($1,$2,1,$3,$4,'start','{}'::jsonb,'whatsapp',$5,$6) RETURNING id`, [A, id, trigger, JSON.stringify(config), JSON.stringify([...nodes, { node_key: 'done', node_type: 'end', config: {} }]), user]);
      await q("UPDATE flows SET published_version_id=$1, status='active' WHERE id=$2", [version.id, id]);
      return id;
    };
    const rule = async (step: string, config: object) => {
      const [{ id }] = await q("INSERT INTO automations(account_id,user_id,name,trigger_type,trigger_config,is_active,channel) VALUES($1,$2,'Offer','order_created','{\"source\":\"shopify\"}',true,'whatsapp') RETURNING id", [A, user]);
      await q('INSERT INTO automation_steps(account_id,automation_id,step_type,step_config,position) VALUES($1,$2,$3,$4,0)', [A, id, step, JSON.stringify(config)]);
      return id as string;
    };
    const offer = await live('manual', {}, [{ node_key: 'start', node_type: 'start', config: { next_node_key: 'promo' } },
      { node_key: 'promo', node_type: 'send_template', config: { template_name: 'promo', language: 'en_US', next_node_key: 'done' } }]);
    await live('order_created', { source: 'shopify' }, [{ node_key: 'start', node_type: 'start', config: { next_node_key: 'next' } },
      { node_key: 'next', node_type: 'actions', config: { actions: [{ type: 'start_flow', flow_id: offer }], next_node_key: 'done' } }]);
    // A language that is not synced here is still a marketing template.
    const sends = await rule('send_template', { template_name: 'promo', language: 'hi' });
    await rule('start_flow', { flow_id: offer });
    const says = (state: string) => ({ id: 1, sms_marketing_consent: { state, consent_updated_at: ago(1) } });
    const [no, yes] = [await customer(), await customer()];
    for (const [c, state, messages] of [[no, 'unsubscribed', 0], [yes, 'subscribed', 3]] as const) {
      sent = [];
      await webhook('orders/create', c.id, { customer: says(state) });
      await dispatch(c.contact);
      expect(sent.length, state).toBe(messages);
      expect((await runs(c.contact)).filter((r) => r.flow_id === offer), state).toHaveLength(2);
    }
    const logs = await q('SELECT contact_id, steps_executed::text AS steps FROM automation_logs WHERE automation_id=$1', [sends]);
    expect(logs.find((l) => l.contact_id === no.contact)!.steps).toContain('template skipped: no_marketing_consent');
  });
});
