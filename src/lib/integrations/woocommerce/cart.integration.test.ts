// v1.4-c on PostgreSQL: a signed cart snapshot from the WordPress plugin becomes one store event and one job, and what stops it.
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { engineSendTemplate } from '@/lib/automations/meta-send';
import { contactMarketingRefusalTx } from '@/lib/commerce/contact-marketing-consent';
import { handleCommerceEventJob } from '@/lib/commerce/event-rules';
import { listNeedsReview, resolveNeedsReview } from '@/lib/needs-review/review';
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { encrypt } from '@/lib/whatsapp/encryption';
import { MetaApiError } from '@/lib/whatsapp/meta-api';
import { processWooCart } from './cart-process';
import { processWooWebhook } from './process';
import { createWooStore, deleteWooStore, stopWooStore } from './stores';

vi.mock('@/lib/webhooks/deliver', () => ({ dispatchWebhookEvent: vi.fn(async () => {}) }));
vi.mock('@/lib/automations/meta-send', () => ({ engineSendTemplate: vi.fn(async () => ({ whatsapp_message_id: 'wamid.cart' })) }));

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const accountA = randomUUID(), accountB = randomUUID(), adminA = randomUUID(), ownerB = randomUUID();
const seed = String(Date.now()).slice(-7);
const host = `cart${seed}.example.com`;
let owner: pg.Client, storeId = '', secret = '', storeB = '', secretB = '', n = 0;

const now = () => Math.floor(Date.now() / 1000);
const newToken = () => randomBytes(16).toString('hex');
/** A national number not used before. */
const newPhone = () => `9${seed}${String(n++).padStart(2, '0')}`;
const snapshot = (token: string, phone: string, over: Record<string, unknown> = {}) => JSON.stringify({
  v: 1, type: 'cart', sent_at: now(), cart_token: token, phone, country: 'IN', first_name: 'Ravi', last_name: 'K', marketing_consent: true, currency: 'INR',
  total: '250.00', item_count: 2, first_item: 'Blue shirt', recovery_url: `https://${host}/?bodhinox_cart=${token}`, ...over,
});
const send = (raw: string, key = secret, id = storeId) => processWooCart({ storeId: id, rawBody: raw,
  headers: new Headers({ 'x-bodhinox-signature': createHmac('sha256', key).update(`bodhinox-cart-v1\n${raw}`).digest('base64') }) });
const order = (id: number, token: string, phone: string, over: Record<string, unknown> = {}, delivery: string | number = id, topic = 'order.created') => {
  const raw = JSON.stringify({ id, number: String(id), status: 'processing', currency: 'INR', total: '250.00', billing: { first_name: 'Ravi', phone, country: 'IN' },
    line_items: [{ quantity: 2 }], meta_data: [{ key: 'bodhinox_cart_token', value: token }, { key: 'bodhinox_whatsapp_optin', value: 'yes' }], ...over });
  return processWooWebhook({ storeId, rawBody: raw, headers: new Headers({ 'x-wc-webhook-topic': topic, 'x-wc-webhook-delivery-id': `c-${delivery}-${seed}`,
    'x-wc-webhook-signature': createHmac('sha256', secret).update(raw).digest('base64') }) });
};
/** A message as class-bodhinox-connect-cart.php and -settings.php build it: these fields, in this order, with PHP's "\/". */
const plugin = (fields: Record<string, unknown>, sentAt = now()) => send(JSON.stringify({ v: 1, sent_at: sentAt, ...fields }).replaceAll('/', '\\/'));
const pluginTick = (token: string, phone: string, sentAt?: number) => plugin({ type: 'cart', cart_token: token, phone, country: 'IN', first_name: 'Ravi', last_name: 'K',
  marketing_consent: true, currency: 'INR', total: '250.00', item_count: 2, first_item: 'Blue shirt', recovery_url: `https://${host}/?bodhinox_cart=${token}` }, sentAt);
/** The plugin has one message for an unticked box and an emptied cart. */
const pluginStop = (token: string, type: 'emptied' | 'ordered', sentAt?: number) => plugin({ type, cart_token: token }, sentAt);
/** Why win-back and the reorder reminder may not go to this phone, or null. */
const marketingRefusal = async (phone: string) => {
  const contact = (await owner.query('SELECT id,blocked_at,opted_out_at FROM contacts WHERE account_id=$1 AND phone LIKE $2', [accountA, `%${phone}`])).rows[0];
  return withTenant({ accountId: accountA, role: 'owner' }, (tx) => contactMarketingRefusalTx(tx, accountA, contact), getWorkerPrisma());
};
const eventOf = async (token: string) => (await owner.query('SELECT * FROM commerce_events WHERE account_id=$1 AND external_id=$2', [accountA, token])).rows[0];
const jobsOf = async (eventId: string) => (await owner.query("SELECT payload,dedupe_key,run_at FROM jobs WHERE tenant_id=$1 AND payload->>'eventId'=$2 ORDER BY created_at", [accountA, eventId])).rows;
const contactsOf = async (phone: string) => (await owner.query('SELECT count(*)::int AS n FROM contacts WHERE account_id=$1 AND phone LIKE $2', [accountA, `%${phone}`])).rows[0].n;
/** The last snapshot moved far enough back for the reminder to be due. */
const quiet = (eventId: string) => owner.query(
  "UPDATE commerce_events SET payload=jsonb_set(payload,'{cart_seen_at}',to_jsonb(($2)::bigint)) WHERE id=$1", [eventId, now() - 3600]);

const admin = { accountId: accountA, userId: adminA, role: 'admin' as const };
const STOPS = [
  ['ordered', 'checkout_completed'], ['emptied', 'cart_emptied'], ['unticked', 'no_marketing_consent'], ['newer cart', 'newer_cart'], ['disconnected', 'store_disconnected'],
] as const;
type Cart = { token: string; phone: string };
/** Stops these carts as the plugin or the admin does. It is over again afterwards, so only the remembered stop can end the series. */
async function stopCarts(stop: (typeof STOPS)[number][0], carts: Cart[]) {
  for (const { token, phone } of carts) {
    if (stop === 'ordered' || stop === 'emptied') await send(snapshot(token, phone, { type: stop }));
    if (stop === 'unticked') await send(snapshot(token, phone, { marketing_consent: false }));
    if (stop === 'newer cart') {
      const newer = newToken();
      await send(snapshot(newer, phone));
      await send(snapshot(newer, phone, { type: 'emptied' }));
    }
  }
  if (stop === 'disconnected') {
    await withTenant(admin, (tx) => deleteWooStore(tx, accountA, storeId));
    await withTenant({ accountId: accountA, role: 'owner' }, (tx) => stopWooStore(tx, accountA, storeId), getWorkerPrisma());
    const created = await withTenant(admin, (tx) => createWooStore(tx, accountA, { storeUrl: `https://${host}` }));
    [storeId, secret] = [created.store.id, created.webhookSecret];
    await owner.query("UPDATE commerce_event_rules SET enabled=true WHERE account_id=$1 AND event='checkout_abandoned'", [accountA]);
  }
}
/** Reminders 2 and 3 switched on and saved. */
async function withSeries() {
  vi.stubEnv('COMMERCE_FOLLOWUPS_ENABLED', 'true');
  const reminder = { template_name: 'cart_1', template_language: 'en', delay_minutes: 60, variable_map: { '1': 'checkout_url' } };
  await owner.query("UPDATE commerce_event_rules SET followups=$2 WHERE account_id=$1 AND event='checkout_abandoned'", [accountA, JSON.stringify([reminder, reminder])]);
}
const keyOf = (id: string, step: number) => (step === 1 ? `commerce:${id}` : `commerce:${id}:step:${step}`);
const runStep = (id: string, step: number) => handleCommerceEventJob(accountA, step === 1 ? { eventId: id } : { eventId: id, step });
const intentOf = async (id: string, step: number) => (await owner.query('SELECT id FROM outbound_intents WHERE idempotency_key=$1', [`${accountA}:${keyOf(id, step)}`])).rows[0].id as string;
const reviewJob = async (intent: string) => (await owner.query('SELECT payload FROM jobs WHERE dedupe_key=$1', [`needs-review:${intent}`])).rows[0]?.payload;
/** A cart whose reminder `step` is due. */
async function dueCart(step: number) {
  const token = newToken(), phone = newPhone();
  await send(snapshot(token, phone));
  const { id } = await eventOf(token);
  await quiet(id);
  for (let s = 1; s < step; s++) await runStep(id, s);
  return { token, phone, id };
}
/** What is recorded for a step and everything after it: [step, status, reason]. */
const recorded = async (id: string, step: number) => {
  const event = (await owner.query('SELECT status,reason FROM commerce_events WHERE id=$1', [id])).rows[0];
  const rows = (await owner.query('SELECT step,status,reason FROM commerce_event_followups WHERE event_id=$1 AND step>=$2 ORDER BY step', [id, step])).rows;
  return [...(step === 1 ? [[1, event.status, event.reason]] : []), ...rows.map((r) => [r.step, r.status, r.reason])];
};

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('WooCommerce carts from the WordPress plugin', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await owner.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Cart test', 'test-only-hash' FROM unnest($1::uuid[]) x", [[adminA, ownerB]]);
    await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Cart A',$2),($3,'Cart B',$4)", [accountA, adminA, accountB, ownerB]);
    await owner.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'admin'),($3,$4,'owner')", [accountA, adminA, accountB, ownerB]);
    await owner.query("INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,waba_id,access_token,status) VALUES($1,$2,$3,$4,$5,'connected')",
      [accountA, adminA, `73${seed}`, `74${seed}`, encrypt('test-only-token')]);
    await owner.query("INSERT INTO message_templates(account_id,user_id,name,body_text,status,category,language) VALUES($1,$2,'cart_1','{{1}}','APPROVED','Marketing','en')", [accountA, adminA]);
    const a = await withTenant({ accountId: accountA, userId: adminA, role: 'admin' }, (tx) => createWooStore(tx, accountA, { storeUrl: `https://${host}` }));
    const b = await withTenant({ accountId: accountB, userId: ownerB, role: 'owner' }, (tx) => createWooStore(tx, accountB, { storeUrl: `https://b-${host}` }));
    [storeId, secret, storeB, secretB] = [a.store.id, a.webhookSecret, b.store.id, b.webhookSecret];
  });
  beforeEach(async () => {
    vi.stubEnv('WOOCOMMERCE_CART_ENABLED', 'true');
    vi.mocked(engineSendTemplate).mockClear();
    await owner.query(`INSERT INTO commerce_event_rules(account_id,source,event,enabled,template_name,template_language,delay_minutes,variable_map)
      VALUES($1,'woocommerce','checkout_abandoned',true,'cart_1','en',30,'{"1":"checkout_url"}') ON CONFLICT(account_id,source,event) DO UPDATE SET enabled=true`, [accountA]);
  });
  afterEach(() => vi.unstubAllEnvs());
  afterAll(async () => {
    if (owner) {
      await owner.query('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[accountA, accountB]]);
      for (const id of [storeId, storeB]) if (id) await owner.query('DELETE FROM webhook_receipts WHERE dedupe_key LIKE $1', [`woocommerce:${id}:%`]);
      await owner.query('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[accountA, accountB]]);
      await owner.query('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[adminA, ownerB]]);
      await owner.end();
    }
    await disconnectDatabases();
  });

  it('records a consented cart once, refreshes it and ignores a replay', async () => {
    const token = newToken(), phone = newPhone(), seen = now() - 900, first = snapshot(token, phone, { sent_at: seen });
    expect(await send(first)).toEqual({ status: 200, body: { status: 'received' } });
    expect((await send(first)).body).toEqual({ status: 'duplicate' });
    expect((await send(snapshot(token, phone, { total: '990.00' }))).body).toEqual({ status: 'updated' });
    // An older snapshot that arrives late changes nothing.
    expect((await send(snapshot(token, phone, { total: '1.00', sent_at: now() - 600 }))).status).toBe(200);
    const event = await eventOf(token);
    expect(event).toMatchObject({ source: 'woocommerce', event: 'checkout_abandoned', status: 'scheduled', reason: null, marketing_consent: true, dedupe_key: `woocommerce:${storeId}:cart:${token}` });
    expect(event.payload).toMatchObject({ total_minor: 99000, checkout_token: token, first_item: 'Blue shirt', customer_name: 'Ravi K',
      // The yes counts from the first snapshot, however often the cart changes.
      consent_at: new Date(seen * 1000).toISOString() });
    expect(JSON.stringify(event.payload)).not.toContain(phone);
    expect(await jobsOf(event.id)).toHaveLength(1);
    expect(await contactsOf(phone)).toBe(1);
  });

  it('stores nothing without the tick, without a usable phone, or without a message that is on', async () => {
    for (const over of [{ marketing_consent: false }, { country: '' }, { item_count: 0 }]) {
      const token = newToken(), phone = newPhone();
      expect((await send(snapshot(token, phone, over))).body).toEqual({ status: 'stopped' });
      expect(await eventOf(token)).toBeUndefined();
      expect(await contactsOf(phone)).toBe(0);
    }
    await owner.query("UPDATE commerce_event_rules SET enabled=false WHERE account_id=$1 AND event='checkout_abandoned'", [accountA]);
    const token = newToken(), phone = newPhone();
    expect((await send(snapshot(token, phone))).body).toEqual({ status: 'skipped' });
    expect(await eventOf(token)).toBeUndefined();
    expect(await contactsOf(phone)).toBe(0);
  });

  it('stops the reminder when the cart is emptied or the box is unticked', async () => {
    for (const [over, reason] of [[{ type: 'emptied' }, 'cart_emptied'], [{ marketing_consent: false }, 'no_marketing_consent']] as const) {
      const token = newToken(), phone = newPhone();
      await send(snapshot(token, phone));
      expect((await send(snapshot(token, phone, over))).body).toEqual({ status: 'stopped' });
      const event = await eventOf(token);
      // Both also end the yes for win-back and the other marketing messages: the plugin reports an untick as 'emptied'.
      expect(event).toMatchObject({ status: 'skipped', reason, marketing_consent: false });
      await quiet(event.id);
      await handleCommerceEventJob(accountA, { eventId: event.id });
    }
    expect(engineSendTemplate).not.toHaveBeenCalled();
  });

  it('the plugin\'s untick ("emptied") ends the yes from the moment it came, "ordered" keeps it', async () => {
    const unticked = newToken(), ordered = newToken(), phones = [newPhone(), newPhone()], ticked = now() - 600;
    for (const [i, token] of [unticked, ordered].entries()) {
      expect((await pluginTick(token, phones[i], ticked)).body).toEqual({ status: 'received' });
      expect(await marketingRefusal(phones[i])).toBeNull();
    }
    const before = Date.now();
    expect((await pluginStop(unticked, 'emptied', now() - 60)).body).toEqual({ status: 'stopped' });
    const event = await eventOf(unticked);
    expect(event).toMatchObject({ status: 'skipped', reason: 'cart_emptied', marketing_consent: false });
    expect(Date.parse(event.payload.consent_at)).toBeGreaterThanOrEqual(before);
    expect(await marketingRefusal(phones[0])).toBe('no_marketing_consent');
    // Action Scheduler sends it once more: the date stays.
    expect((await pluginStop(unticked, 'emptied')).body).toEqual({ status: 'stopped' });
    expect((await eventOf(unticked)).payload.consent_at).toBe(event.payload.consent_at);

    expect((await pluginStop(ordered, 'ordered')).body).toEqual({ status: 'stopped' });
    expect(await eventOf(ordered)).toMatchObject({ status: 'skipped', reason: 'checkout_completed', marketing_consent: true,
      payload: { consent_at: new Date(ticked * 1000).toISOString() } });
    expect(await marketingRefusal(phones[1])).toBeNull();
  });

  it('block checkout: ticked after the draft order was created, unticked, ordered: a no, whichever message comes first', async () => {
    for (const [i, stopFirst] of [true, false].entries()) {
      const token = newToken(), phone = newPhone();
      expect((await pluginTick(token, phone, now() - 300)).body).toEqual({ status: 'received' });
      // The order keeps the draft's date, which is before the tick, and has the token of the new cart the untick started.
      const placed = () => order(7100 + i, newToken(), phone, { date_created_gmt: new Date(Date.now() - 600_000).toISOString().slice(0, 19),
        meta_data: [{ key: 'bodhinox_cart_token', value: newToken() }, { key: 'bodhinox_whatsapp_optin', value: 'no' }] });
      const steps = [() => pluginStop(token, 'emptied'), placed];
      for (const step of stopFirst ? steps : steps.reverse()) expect((await step()).status).toBe(200);
      expect(await marketingRefusal(phone)).toBe('no_marketing_consent');
    }
  });

  it('a repeated order event ends its yes only when the buyer said no, not when it says nothing (every switch off)', async () => {
    vi.stubEnv('WOOCOMMERCE_CART_ENABLED', '');
    await owner.query("UPDATE woocommerce_stores SET consent_meta_key='wa_ok' WHERE id=$1", [storeId]);
    await owner.query(`INSERT INTO commerce_event_rules(account_id,source,event,enabled,template_name,template_language,delay_minutes,variable_map)
      VALUES($1,'woocommerce','order_paid',true,'cart_1','en',30,'{"1":"order_number"}')`, [accountA]);
    try {
      // The order itself creates the contact, so process.ts passes a missing answer on as false.
      for (const [id, repeat, sent] of [[7201, [{ key: 'wa_ok', value: 'no' }], false], [7202, [], true]] as const) {
        vi.mocked(engineSendTemplate).mockClear();
        const phone = newPhone(), body = { date_paid_gmt: new Date().toISOString().slice(0, 19) };
        expect((await order(id, newToken(), phone, { ...body, meta_data: [{ key: 'wa_ok', value: 'yes' }] }, `${id}-1`, 'order.updated')).status).toBe(200);
        const paid = async () => (await owner.query("SELECT * FROM commerce_events WHERE account_id=$1 AND external_id=$2 AND event='order_paid'", [accountA, String(id)])).rows[0];
        expect(await paid()).toMatchObject({ status: 'scheduled', marketing_consent: true });
        expect((await order(id, newToken(), phone, { ...body, meta_data: repeat }, `${id}-2`, 'order.updated')).status).toBe(200);
        expect((await paid()).marketing_consent).toBe(sent);
        await handleCommerceEventJob(accountA, { eventId: (await paid()).id });
        expect(await paid()).toMatchObject(sent ? { status: 'sent', reason: null } : { status: 'skipped', reason: 'no_marketing_consent' });
        expect(engineSendTemplate).toHaveBeenCalledTimes(sent ? 1 : 0);
      }
    } finally {
      await owner.query("DELETE FROM commerce_event_rules WHERE account_id=$1 AND event='order_paid'", [accountA]);
      await owner.query('UPDATE woocommerce_stores SET consent_meta_key=NULL WHERE id=$1', [storeId]);
    }
  });

  it('waits for the shopper to be quiet, then sends once', async () => {
    const token = newToken();
    await send(snapshot(token, newPhone()));
    const { id } = await eventOf(token);
    await handleCommerceEventJob(accountA, { eventId: id });
    await handleCommerceEventJob(accountA, { eventId: id });
    expect(engineSendTemplate).not.toHaveBeenCalled();
    const event = await eventOf(token), jobs = await jobsOf(id);
    expect(event.status).toBe('scheduled');
    expect(jobs).toHaveLength(2);
    expect(jobs[1].payload).toEqual({ eventId: id });
    expect(jobs[1].run_at.getTime()).toBe((event.payload.cart_seen_at + 30 * 60) * 1000);
    expect(event.scheduled_for.getTime()).toBe(jobs[1].run_at.getTime());
    await quiet(id);
    await handleCommerceEventJob(accountA, jobs[1].payload);
    await handleCommerceEventJob(accountA, jobs[0].payload);
    expect(engineSendTemplate).toHaveBeenCalledTimes(1);
    expect(vi.mocked(engineSendTemplate).mock.calls[0][0]).toMatchObject({ templateName: 'cart_1', params: [`https://${host}/?bodhinox_cart=${token}`] });
    expect(await eventOf(token)).toMatchObject({ status: 'sent', reason: null });
    // A snapshot after the send changes nothing.
    await send(snapshot(token, newPhone(), { total: '5.00' }));
    expect((await eventOf(token)).payload.total_minor).toBe(25000);
  });

  it('sends nothing once an order carries the cart’s token', async () => {
    const token = newToken(), phone = newPhone();
    await send(snapshot(token, phone));
    expect((await order(7001, token, phone)).status).toBe(200);
    const { id } = await eventOf(token);
    await quiet(id);
    await handleCommerceEventJob(accountA, { eventId: id });
    expect(await eventOf(token)).toMatchObject({ status: 'skipped', reason: 'checkout_completed' });
    expect(engineSendTemplate).not.toHaveBeenCalled();
  });

  it('sends nothing once the customer ordered with another token', async () => {
    const token = newToken(), phone = newPhone();
    await send(snapshot(token, phone));
    expect((await order(7002, newToken(), phone)).status).toBe(200);
    const { id } = await eventOf(token);
    await quiet(id);
    await handleCommerceEventJob(accountA, { eventId: id });
    expect(await eventOf(token)).toMatchObject({ status: 'skipped', reason: 'checkout_completed' });
    expect(engineSendTemplate).not.toHaveBeenCalled();
  });

  it('reminds one phone only of its newest cart, also when two arrive together', async () => {
    for (const together of [false, true]) {
      vi.mocked(engineSendTemplate).mockClear();
      const tokens = [newToken(), newToken()], phone = newPhone();
      if (together) await Promise.all(tokens.map((token) => send(snapshot(token, phone))));
      else for (const token of tokens) await send(snapshot(token, phone));
      const events = await Promise.all(tokens.map(eventOf));
      expect(events[0].contact_id).toBe(events[1].contact_id);
      expect(events.filter((e) => e.status === 'scheduled')).toHaveLength(1);
      expect(events.filter((e) => e.reason === 'newer_cart')).toHaveLength(1);
      if (!together) expect(events[1].status).toBe('scheduled');
      for (const { id } of events) {
        await quiet(id);
        await handleCommerceEventJob(accountA, { eventId: id });
      }
      expect(engineSendTemplate).toHaveBeenCalledTimes(1);
    }
  });

  it('a newer cart ends the older series, and the fourth cart in a day gets no reminder', async () => {
    const tokens = [newToken(), newToken(), newToken(), newToken()], phone = newPhone();
    await send(snapshot(tokens[0], phone));
    const { id } = await eventOf(tokens[0]);
    await owner.query("UPDATE commerce_events SET status='sent' WHERE id=$1", [id]);
    await owner.query('INSERT INTO commerce_event_followups(account_id,event_id,step,scheduled_for) VALUES($1,$2,2,now())', [accountA, id]);
    for (const token of tokens.slice(1)) await send(snapshot(token, phone));
    expect((await owner.query('SELECT status,reason FROM commerce_event_followups WHERE event_id=$1', [id])).rows).toEqual([{ status: 'skipped', reason: 'newer_cart' }]);
    const states = (await Promise.all(tokens.map(eventOf))).map((e) => [e.status, e.reason]);
    expect(states).toEqual([['sent', null], ['skipped', 'newer_cart'], ['scheduled', null], ['skipped', 'cart_limit']]);
  });

  it('ends the reminders when the plugin says the cart was ordered, without any order webhook', async () => {
    const ordered = async (token: string) => (await send(snapshot(token, '', { type: 'ordered' }))).body;
    // Before the first reminder.
    const early = newToken(), phone = newPhone();
    await send(snapshot(early, phone));
    expect(await ordered(early)).toEqual({ status: 'stopped' });
    expect(await eventOf(early)).toMatchObject({ status: 'skipped', reason: 'checkout_completed' });
    // After it, with reminder 2 waiting.
    const late = newToken();
    await send(snapshot(late, newPhone()));
    const { id } = await eventOf(late);
    await owner.query("UPDATE commerce_events SET status='sent' WHERE id=$1", [id]);
    await owner.query('INSERT INTO commerce_event_followups(account_id,event_id,step,scheduled_for) VALUES($1,$2,2,now())', [accountA, id]);
    expect(await ordered(late)).toEqual({ status: 'stopped' });
    expect((await eventOf(late)).status).toBe('sent');
    expect((await owner.query('SELECT status,reason FROM commerce_event_followups WHERE event_id=$1', [id])).rows).toEqual([{ status: 'skipped', reason: 'checkout_completed' }]);
    // A snapshot that arrives after the order starts nothing.
    const crossed = newToken();
    expect(await ordered(crossed)).toEqual({ status: 'stopped' });
    expect((await send(snapshot(crossed, phone, { sent_at: now() - 5 }))).body).toEqual({ status: 'stopped' });
    expect(await eventOf(crossed)).toBeUndefined();
  });

  it('remembers a stop that arrives before its cart', async () => {
    const token = newToken(), phone = newPhone(), late = snapshot(token, phone, { sent_at: now() - 5 });
    expect((await send(snapshot(token, '', { type: 'emptied' }))).body).toEqual({ status: 'stopped' });
    expect((await send(late)).body).toEqual({ status: 'stopped' });
    expect(await eventOf(token)).toBeUndefined();
    expect(await contactsOf(phone)).toBe(0);
  });

  it('skips a waiting reminder when the switch was turned off', async () => {
    const token = newToken();
    await send(snapshot(token, newPhone()));
    const { id } = await eventOf(token);
    await quiet(id);
    vi.stubEnv('WOOCOMMERCE_CART_ENABLED', '');
    await handleCommerceEventJob(accountA, { eventId: id });
    expect(await eventOf(token)).toMatchObject({ status: 'skipped', reason: 'disabled' });
    expect(engineSendTemplate).not.toHaveBeenCalled();
  });

  it('refuses another workspace’s secret and writes nothing', async () => {
    const token = newToken();
    expect((await send(snapshot(token, newPhone()), secretB)).status).toBe(401);
    expect((await send(snapshot(token, newPhone()), secret, storeB)).status).toBe(401);
    expect((await owner.query('SELECT 1 FROM commerce_events WHERE external_id=$1', [token])).rows).toEqual([]);
  });

  it.each(STOPS)('%s while a reminder is unclear: "It was sent" queues nothing more and "Send again" sends nothing', async (stop, reason) => {
    await withSeries();
    /** A cart whose reminder `step` has an unclear outcome. */
    const unclear = async (step: 1 | 2) => {
      const cart = await dueCart(step);
      vi.mocked(engineSendTemplate).mockRejectedValueOnce(new Error('socket hang up'));
      await expect(runStep(cart.id, step)).rejects.toThrow();
      await owner.query("UPDATE jobs SET status='failed' WHERE dedupe_key=$1", [keyOf(cart.id, step)]);
      return { ...cart, intent: await intentOf(cart.id, step) };
    };
    const sent = await unclear(2), again = await unclear(2), first = await unclear(1);
    await stopCarts(stop, [sent, again, first]);
    await resolveNeedsReview(admin, sent.intent, 'was_sent');
    for (const { intent } of [again, first]) await resolveNeedsReview(admin, intent, 'send_again');
    vi.mocked(engineSendTemplate).mockClear();
    for (const { intent } of [sent, again, first]) await handleCommerceEventJob(accountA, await reviewJob(intent));
    expect(await recorded(sent.id, 2)).toEqual([[2, 'sent', null]]);
    expect(await recorded(again.id, 2)).toEqual([[2, 'skipped', reason]]);
    expect(await eventOf(first.token)).toMatchObject({ status: 'skipped', reason });
    expect(engineSendTemplate).not.toHaveBeenCalled();
  });

  describe.each(STOPS)('%s while a message is being sent', (stop, reason) => {
    /** Reminder `step` is sent, the stop arrives during it, and then it ends as `outcome` says. */
    const stoppedDuring = async (step: number, outcome: 'delivered' | 'unclear' | 'refused') => {
      await withSeries();
      const cart = await dueCart(step);
      vi.mocked(engineSendTemplate).mockImplementationOnce(async () => {
        await stopCarts(stop, [cart]);
        if (outcome === 'unclear') throw new Error('socket hang up');
        if (outcome === 'refused') throw new MetaApiError('refused', { httpStatus: 400 } as never);
        return { whatsapp_message_id: 'wamid.cart' };
      });
      if (outcome === 'unclear') await expect(runStep(cart.id, step)).rejects.toThrow('reconciliation');
      else await runStep(cart.id, step);
      await owner.query("UPDATE jobs SET status='failed' WHERE dedupe_key=$1", [keyOf(cart.id, step)]);
      vi.mocked(engineSendTemplate).mockClear();
      return cart;
    };
    /** An unclear first message keeps its stop as a skipped step 2, reminders 2 and 3 keep it on their own row. */
    const unclearRows = (step: number) => (step === 1 ? [[1, 'scheduled', 'outcome_unknown'], [2, 'skipped', reason]] : [[step, 'scheduled', reason]]);
    const nothingMore = async (id: string, step: number) => {
      for (const s of [1, 2, 3]) await runStep(id, s);
      expect(engineSendTemplate).not.toHaveBeenCalled();
      expect((await jobsOf(id)).filter((j) => (j.payload.step ?? 1) > step)).toEqual([]);
    };

    it.each([1, 2, 3])('message %i unclear: it is open for review, and neither answer sends or queues anything', async (step) => {
      for (const answer of ['was_sent', 'send_again'] as const) {
        const { id } = await stoppedDuring(step, 'unclear'), intent = await intentOf(id, step);
        expect(await recorded(id, step)).toEqual(unclearRows(step));
        // The same job delivered once more keeps the stop.
        await expect(runStep(id, step)).rejects.toThrow('reconciliation');
        expect(await recorded(id, step)).toEqual(unclearRows(step));
        expect((await listNeedsReview(admin, { kind: 'store_event' })).items.map((i) => i.id)).toContain(intent);
        await resolveNeedsReview(admin, intent, answer);
        const job = await reviewJob(intent);
        // "It was sent" settles the first message at once, without a job.
        expect(job === undefined).toBe(step === 1 && answer === 'was_sent');
        if (job) await handleCommerceEventJob(accountA, job);
        const marker = step === 1 ? [[2, 'skipped', reason]] : [];
        expect(await recorded(id, step)).toEqual([answer === 'was_sent' ? [step, 'sent', step === 1 ? 'outcome_unknown' : null] : [step, 'skipped', reason], ...marker]);
        await nothingMore(id, step);
      }
    });

    it.each([1, 2, 3])('message %i delivered: it is recorded as sent and queues nothing; refused: the stop stays', async (step) => {
      const delivered = await stoppedDuring(step, 'delivered');
      expect(await recorded(delivered.id, step)).toEqual([[step, 'sent', null]]);
      await nothingMore(delivered.id, step);
      const refused = await stoppedDuring(step, 'refused');
      expect(await recorded(refused.id, step)).toEqual([[step, 'skipped', reason]]);
      await nothingMore(refused.id, step);
    });
  });

  it.each([1, 2, 3])('a stop after the worker died while sending message %i is kept, and the next delivery settles the message', async (step) => {
    await withSeries();
    const lost = async (status: string) => {
      const cart = await dueCart(step);
      await owner.query('INSERT INTO outbound_intents(account_id,idempotency_key,status) VALUES($1,$2,$3)', [accountA, `${accountA}:${keyOf(cart.id, step)}`, status]);
      await stopCarts('emptied', [cart]);
      expect(await recorded(cart.id, step)).toEqual([[step, 'skipped', 'cart_emptied']]);
      vi.mocked(engineSendTemplate).mockClear();
      return cart.id;
    };
    const unclear = await lost('dispatching');
    await expect(runStep(unclear, step)).rejects.toThrow('reconciliation');
    expect(await recorded(unclear, step)).toEqual(step === 1 ? [[1, 'scheduled', 'outcome_unknown'], [2, 'skipped', 'cart_emptied']] : [[step, 'scheduled', 'cart_emptied']]);
    const accepted = await lost('accepted');
    await runStep(accepted, step);
    expect(await recorded(accepted, step)).toEqual([[step, 'sent', null]]);
    const failed = await lost('failed');
    await runStep(failed, step);
    expect(await recorded(failed, step)).toEqual([[step, 'skipped', 'cart_emptied']]);
    expect(engineSendTemplate).not.toHaveBeenCalled();
  });

  it('a disconnect stops the store’s events and reminders, and later or crossing carts get 404', async () => {
    const waiting = newToken(), sent = newToken(), unclear = newToken();
    for (const token of [waiting, sent, unclear]) await send(snapshot(token, newPhone()));
    for (const [token, reason] of [[sent, null], [unclear, 'outcome_unknown']] as const) {
      const { id } = await eventOf(token);
      await owner.query("UPDATE commerce_events SET status='sent' WHERE id=$1", [id]);
      await owner.query('INSERT INTO commerce_event_followups(account_id,event_id,step,reason,scheduled_for) VALUES($1,$2,2,$3,now())', [accountA, id, reason]);
    }
    expect(await withTenant({ accountId: accountA, userId: adminA, role: 'admin' }, (tx) => deleteWooStore(tx, accountA, storeId))).toBe(true);
    await withTenant({ accountId: accountA, role: 'owner' }, (tx) => stopWooStore(tx, accountA, storeId), getWorkerPrisma());
    expect(await eventOf(waiting)).toMatchObject({ status: 'skipped', reason: 'store_disconnected' });
    const row = async (token: string) => (await owner.query('SELECT status,reason FROM commerce_event_followups WHERE event_id=$1', [(await eventOf(token)).id])).rows[0];
    expect(await row(sent)).toEqual({ status: 'skipped', reason: 'store_disconnected' });
    expect(await row(unclear)).toEqual({ status: 'scheduled', reason: 'store_disconnected' });
    const late = newToken();
    expect((await send(snapshot(late, newPhone()))).status).toBe(404);
    expect(await eventOf(late)).toBeUndefined();
  });

  it('rolls everything back when the store goes away while a cart is being recorded', async () => {
    const created = await withTenant({ accountId: accountA, userId: adminA, role: 'admin' }, (tx) => createWooStore(tx, accountA, { storeUrl: `https://${host}` }));
    [storeId, secret] = [created.store.id, created.webhookSecret];
    const token = newToken(), phone = newPhone(), raw = snapshot(token, phone);
    // Holds the rule row's table so the cart waits inside its transaction, after it found the store.
    const other = new pg.Client({ connectionString: ownerUrl });
    await other.connect();
    try {
      await other.query('BEGIN');
      await other.query('LOCK TABLE commerce_event_rules IN ACCESS EXCLUSIVE MODE');
      const pending = send(raw);
      for (let i = 0; i < 100; i++) {
        const waiting = await other.query("SELECT 1 FROM pg_locks WHERE relation='commerce_event_rules'::regclass AND NOT granted");
        if (waiting.rowCount) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      await owner.query('DELETE FROM woocommerce_stores WHERE id=$1', [storeId]);
      await other.query('COMMIT');
      expect((await pending).status).toBe(404);
    } finally {
      await other.end();
    }
    expect(await eventOf(token)).toBeUndefined();
    expect(await contactsOf(phone)).toBe(0);
    expect((await owner.query('SELECT 1 FROM webhook_receipts WHERE dedupe_key LIKE $1', [`woocommerce:${storeId}:%`])).rows).toEqual([]);
  });
});
