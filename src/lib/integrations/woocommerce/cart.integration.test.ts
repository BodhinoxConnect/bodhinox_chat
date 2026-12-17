// v1.4-c on PostgreSQL: a signed cart snapshot from the WordPress plugin becomes one store event and one job, and what stops it.
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { engineSendTemplate } from '@/lib/automations/meta-send';
import { handleCommerceEventJob } from '@/lib/commerce/event-rules';
import { resolveNeedsReview } from '@/lib/needs-review/review';
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { encrypt } from '@/lib/whatsapp/encryption';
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
const order = (id: number, token: string, phone: string) => {
  const raw = JSON.stringify({ id, number: String(id), status: 'processing', currency: 'INR', total: '250.00', billing: { first_name: 'Ravi', phone, country: 'IN' },
    line_items: [{ quantity: 2 }], meta_data: [{ key: 'bodhinox_cart_token', value: token }, { key: 'bodhinox_whatsapp_optin', value: 'yes' }] });
  return processWooWebhook({ storeId, rawBody: raw, headers: new Headers({ 'x-wc-webhook-topic': 'order.created', 'x-wc-webhook-delivery-id': `c-${id}-${seed}`,
    'x-wc-webhook-signature': createHmac('sha256', secret).update(raw).digest('base64') }) });
};
const eventOf = async (token: string) => (await owner.query('SELECT * FROM commerce_events WHERE account_id=$1 AND external_id=$2', [accountA, token])).rows[0];
const jobsOf = async (eventId: string) => (await owner.query("SELECT payload,dedupe_key,run_at FROM jobs WHERE tenant_id=$1 AND payload->>'eventId'=$2 ORDER BY created_at", [accountA, eventId])).rows;
const contactsOf = async (phone: string) => (await owner.query('SELECT count(*)::int AS n FROM contacts WHERE account_id=$1 AND phone LIKE $2', [accountA, `%${phone}`])).rows[0].n;
/** The last snapshot moved far enough back for the reminder to be due. */
const quiet = (eventId: string) => owner.query(
  "UPDATE commerce_events SET payload=jsonb_set(payload,'{cart_seen_at}',to_jsonb(($2)::bigint)) WHERE id=$1", [eventId, now() - 3600]);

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
    const token = newToken(), phone = newPhone(), first = snapshot(token, phone);
    expect(await send(first)).toEqual({ status: 200, body: { status: 'received' } });
    expect((await send(first)).body).toEqual({ status: 'duplicate' });
    expect((await send(snapshot(token, phone, { total: '990.00' }))).body).toEqual({ status: 'updated' });
    // An older snapshot that arrives late changes nothing.
    expect((await send(snapshot(token, phone, { total: '1.00', sent_at: now() - 600 }))).status).toBe(200);
    const event = await eventOf(token);
    expect(event).toMatchObject({ source: 'woocommerce', event: 'checkout_abandoned', status: 'scheduled', reason: null, marketing_consent: true, dedupe_key: `woocommerce:${storeId}:cart:${token}` });
    expect(event.payload).toMatchObject({ total_minor: 99000, checkout_token: token, first_item: 'Blue shirt', customer_name: 'Ravi K' });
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
      expect(event).toMatchObject({ status: 'skipped', reason });
      await quiet(event.id);
      await handleCommerceEventJob(accountA, { eventId: event.id });
    }
    expect(engineSendTemplate).not.toHaveBeenCalled();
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

  it.each([
    ['ordered', 'checkout_completed'], ['emptied', 'cart_emptied'], ['unticked', 'no_marketing_consent'], ['newer cart', 'newer_cart'], ['disconnected', 'store_disconnected'],
  ])('%s while a reminder is unclear: "It was sent" queues nothing more and "Send again" sends nothing', async (stop, reason) => {
    vi.stubEnv('COMMERCE_FOLLOWUPS_ENABLED', 'true');
    const admin = { accountId: accountA, userId: adminA, role: 'admin' as const };
    const reminder = { template_name: 'cart_1', template_language: 'en', delay_minutes: 60, variable_map: { '1': 'checkout_url' } };
    await owner.query("UPDATE commerce_event_rules SET followups=$2 WHERE account_id=$1 AND event='checkout_abandoned'", [accountA, JSON.stringify([reminder, reminder])]);
    const intentOf = async (key: string) => (await owner.query('SELECT id FROM outbound_intents WHERE idempotency_key=$1', [`${accountA}:${key}`])).rows[0].id as string;
    /** A cart whose reminder `step` has an unclear outcome. */
    const unclear = async (step: 1 | 2) => {
      const token = newToken(), phone = newPhone();
      await send(snapshot(token, phone));
      const { id } = await eventOf(token);
      await quiet(id);
      if (step === 2) await handleCommerceEventJob(accountA, { eventId: id });
      vi.mocked(engineSendTemplate).mockRejectedValueOnce(new Error('socket hang up'));
      await expect(handleCommerceEventJob(accountA, step === 2 ? { eventId: id, step } : { eventId: id })).rejects.toThrow();
      const key = step === 2 ? `commerce:${id}:step:2` : `commerce:${id}`;
      await owner.query("UPDATE jobs SET status='failed' WHERE dedupe_key=$1", [key]);
      return { token, phone, id, intent: await intentOf(key) };
    };
    const sent = await unclear(2), again = await unclear(2), first = await unclear(1);
    for (const { token, phone } of [sent, again, first]) {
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
    await resolveNeedsReview(admin, sent.intent, 'was_sent');
    for (const { intent } of [again, first]) await resolveNeedsReview(admin, intent, 'send_again');
    vi.mocked(engineSendTemplate).mockClear();
    for (const { intent } of [sent, again, first])
      await handleCommerceEventJob(accountA, (await owner.query('SELECT payload FROM jobs WHERE dedupe_key=$1', [`needs-review:${intent}`])).rows[0].payload);
    const row = async (id: string) => (await owner.query('SELECT step,status,reason FROM commerce_event_followups WHERE event_id=$1 ORDER BY step', [id])).rows;
    expect(await row(sent.id)).toEqual([{ step: 2, status: 'sent', reason: null }]);
    expect(await row(again.id)).toEqual([{ step: 2, status: 'skipped', reason }]);
    expect(await eventOf(first.token)).toMatchObject({ status: 'skipped', reason });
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
