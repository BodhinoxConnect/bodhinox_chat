// v1.4-c on PostgreSQL: reminders 2 and 3 of an abandoned checkout: order, stops, unclear sends and tenancy.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { UncertainDispatchError } from '@/lib/jobs/dispatch';
import { listNeedsReview, resolveNeedsReview } from '@/lib/needs-review/review';
import { encrypt } from '@/lib/whatsapp/encryption';
import { MetaApiError } from '@/lib/whatsapp/meta-api';
import { deleteCommerceRule, stopRemindersOfRule } from '@/lib/integrations/commerce-rules';
import { stopShopifyStore } from '@/lib/integrations/shopify/store';
import { followupKey, getFollowups, saveFollowups, stopFollowupsTx, type CommerceFollowupStep } from './event-followups';
import { handleCommerceEventJob, recordCommerceEvent } from './event-rules';

const meta = vi.hoisted(() => ({ send: vi.fn() }));
const pause = vi.hoisted(() => ({ on: false }));
vi.mock('@/lib/automations/meta-send', () => ({ engineSendTemplate: meta.send }));
vi.mock('@/lib/webhooks/deliver', () => ({ dispatchWebhookEvent: vi.fn(async () => {}) }));
vi.mock('@/lib/whatsapp/bot-pause', async (original) => ({ ...(await original<object>()), botRepliesPaused: async () => pause.on }));

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const accountA = randomUUID(), accountB = randomUUID(), adminA = randomUUID(), agentA = randomUUID(), viewerA = randomUUID(), ownerB = randomUUID();
const as = (userId: string, role: TenantContext['role'], accountId = accountA) => ({ accountId, userId, role });
const asWorker = (accountId = accountA): TenantContext => ({ accountId, role: 'owner' });
const seed = String(Date.now()).slice(-7);
let owner: pg.Client, n = 0;

const STEPS: CommerceFollowupStep[] = [
  { template_name: 'cart_2', template_language: 'en', delay_minutes: 60, variable_map: { '1': 'checkout_url' } },
  { template_name: 'cart_3', template_language: null, delay_minutes: 1440, variable_map: {} },
];
/** A recorded abandoned checkout of a new customer. */
async function checkout(source: 'shopify' | 'woocommerce' = 'shopify', phone = `+9197${seed}${n++}`.padEnd(13, '0')) {
  const token = randomUUID();
  const result = await withTenant(asWorker(), (tx) => recordCommerceEvent(tx, {
    accountId: accountA, source, event: 'checkout_abandoned', dedupeKey: `${source}:x:${token}`, externalId: token, phone, name: 'Asha',
    marketingConsent: true, payload: { checkout_token: token, checkout_url: `https://s.example/${token}` },
  }), getWorkerPrisma());
  expect(result.status).toBe('scheduled');
  return { id: result.eventId, token, phone, contactId: result.contactId! };
}
const run = (eventId: string, step?: number) => handleCommerceEventJob(accountA, step ? { eventId, step } : { eventId });
const rows = async (eventId: string) => (await owner.query(
  'SELECT step,status,reason,scheduled_for,settled_at FROM commerce_event_followups WHERE event_id=$1 ORDER BY step', [eventId])).rows;
const result = async (eventId: string) => (await rows(eventId)).map((r) => [r.step, r.status, r.reason]);
const jobs = async (eventId: string) => (await owner.query(
  "SELECT payload,dedupe_key,run_at,type FROM jobs WHERE tenant_id=$1 AND payload->>'eventId'=$2 ORDER BY (payload->>'step') NULLS FIRST", [accountA, eventId])).rows;
const sentTemplates = () => meta.send.mock.calls.map(([input]) => (input as { templateName: string }).templateName);

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('reminders 2 and 3 of an abandoned checkout', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await owner.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Series test', 'test-only-hash' FROM unnest($1::uuid[]) x", [[adminA, agentA, viewerA, ownerB]]);
    await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Series A',$2),($3,'Series B',$4)", [accountA, adminA, accountB, ownerB]);
    await owner.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'admin'),($1,$3,'agent'),($1,$4,'viewer'),($5,$6,'owner')", [accountA, adminA, agentA, viewerA, accountB, ownerB]);
    await owner.query("INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,waba_id,access_token,status) VALUES($1,$2,$3,$4,$5,'connected')",
      [accountA, adminA, `75${seed}`, `76${seed}`, encrypt('test-only-token')]);
    await owner.query(`INSERT INTO message_templates(account_id,user_id,name,body_text,status,category,language) VALUES
      ($1,$2,'cart_1','Hi','APPROVED','Marketing','en'),($1,$2,'cart_2','{{1}}','APPROVED','Marketing','en'),($1,$2,'cart_3','Last call','APPROVED','Marketing','en'),
      ($1,$2,'waiting','Hi','PENDING','Marketing','en')`, [accountA, adminA]);
    await owner.query(`INSERT INTO commerce_event_rules(account_id,source,event,enabled,template_name,template_language) VALUES
      ($1,'shopify','checkout_abandoned',true,'cart_1','en'),($1,'woocommerce','checkout_abandoned',true,'cart_1','en')`, [accountA]);
    for (const source of ['shopify', 'woocommerce'] as const) await withTenant(as(adminA, 'admin'), (tx) => saveFollowups(tx, accountA, source, STEPS));
  });
  beforeEach(async () => {
    vi.stubEnv('COMMERCE_FOLLOWUPS_ENABLED', 'true');
    vi.stubEnv('WOOCOMMERCE_CART_ENABLED', 'true');
    pause.on = false;
    meta.send.mockReset().mockResolvedValue({ whatsapp_message_id: 'wamid.series' });
    await owner.query('UPDATE commerce_event_rules SET enabled=true WHERE account_id=$1', [accountA]);
  });
  afterEach(() => vi.unstubAllEnvs());
  afterAll(async () => {
    if (owner) {
      await owner.query('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[accountA, accountB]]);
      await owner.query('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[accountA, accountB]]);
      await owner.query('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[adminA, agentA, viewerA, ownerB]]);
      await owner.end();
    }
    await disconnectDatabases();
  });

  it.each(['shopify', 'woocommerce'] as const)('sends three messages for %s, each queued only after the one before was sent', async (source) => {
    const { id, token } = await checkout(source);
    expect(await jobs(id)).toHaveLength(1);
    // Too early: no row yet, so nothing happens.
    await run(id, 2);
    expect(meta.send).not.toHaveBeenCalled();
    for (const [step, delay] of [[1, 60], [2, 1440]] as const) {
      const before = Date.now();
      await run(id, step === 1 ? undefined : step);
      const row = (await rows(id)).at(-1), job = (await jobs(id)).at(-1);
      expect(row).toMatchObject({ step: step + 1, status: 'scheduled', reason: null, settled_at: null });
      expect(row.scheduled_for.getTime()).toBeGreaterThanOrEqual(before + delay * 60_000 - 1000);
      expect(row.scheduled_for.getTime()).toBeLessThanOrEqual(Date.now() + delay * 60_000 + 1000);
      expect(job).toMatchObject({ type: 'commerce.event_send', payload: { eventId: id, step: step + 1 }, dedupe_key: followupKey(id, step + 1), run_at: row.scheduled_for });
    }
    await run(id, 3);
    // Every job delivered again: nothing more is sent.
    for (const step of [undefined, 2, 3]) await run(id, step);
    expect(sentTemplates()).toEqual(['cart_1', 'cart_2', 'cart_3']);
    expect(meta.send.mock.calls[1][0]).toMatchObject({ params: [`https://s.example/${token}`] });
    expect(await result(id)).toEqual([[2, 'sent', null], [3, 'sent', null]]);
    expect(await jobs(id)).toHaveLength(3);
    const keys = (await owner.query('SELECT idempotency_key FROM outbound_intents WHERE account_id=$1 AND idempotency_key LIKE $2 ORDER BY 1', [accountA, `%${id}%`])).rows;
    expect(keys.map((r) => r.idempotency_key.slice(37))).toEqual([`commerce:${id}`, followupKey(id, 2), followupKey(id, 3)]);
  });

  it('refuses a job with an unknown step', async () => {
    for (const step of [0, 4, '2', null]) await expect(handleCommerceEventJob(accountA, { eventId: randomUUID(), step })).rejects.toThrow('Invalid commerce event job');
  });

  it.each([
    ['checkout_completed', async ({ token }: { token: string }) => {
      await owner.query("INSERT INTO commerce_events(account_id,source,event,dedupe_key,payload) VALUES($1,'shopify','order_created',$2,$3)", [accountA, `o:${token}`, JSON.stringify({ checkout_token: token })]);
    }],
    ['contact_opted_out', async ({ contactId }: { contactId: string }) => { await owner.query('UPDATE contacts SET opted_out_at=now() WHERE id=$1', [contactId]); }],
    ['contact_blocked', async ({ contactId }: { contactId: string }) => { await owner.query('UPDATE contacts SET blocked_at=now() WHERE id=$1', [contactId]); }],
    ['bot_paused', async () => { pause.on = true; }],
    ['rule_disabled', async () => { await owner.query('UPDATE commerce_event_rules SET enabled=false WHERE account_id=$1', [accountA]); }],
    ['disabled', async () => { vi.stubEnv('COMMERCE_FOLLOWUPS_ENABLED', ''); }],
  ])('stops between the steps: %s', async (reason, change) => {
    const event = await checkout();
    await run(event.id);
    await change(event);
    await run(event.id, 2);
    expect(await result(event.id)).toEqual([[2, 'skipped', reason]]);
    expect((await rows(event.id))[0].settled_at).toBeInstanceOf(Date);
    expect(sentTemplates()).toEqual(['cart_1']);
    expect(await jobs(event.id)).toHaveLength(2);
    expect((await owner.query('SELECT status FROM commerce_events WHERE id=$1', [event.id])).rows[0].status).toBe('sent');
  });

  describe('the contact’s newest marketing answer at send time', () => {
    const at = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
    const event = (name: 'checkout_abandoned' | 'order_paid', phone: string, consent: boolean | null, consentAt?: string, accountId = accountA) => {
      const token = randomUUID();
      return withTenant(asWorker(accountId), (tx) => recordCommerceEvent(tx, {
        accountId, source: 'shopify', event: name, dedupeKey: `answer:${token}`, externalId: token, phone, name: 'Asha', marketingConsent: consent,
        payload: { checkout_token: token, ...(consentAt ? { consent_at: consentAt } : {}) },
      }), getWorkerPrisma());
    };
    const customer = async (accountId = accountA, user = adminA) => {
      const phone = `+9196${seed}${n++}`.padEnd(13, '0');
      const { id } = (await owner.query("INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,'Asha') RETURNING id", [accountId, user, phone])).rows[0];
      return { id: id as string, phone };
    };
    const outcome = async (id: string) => (await owner.query('SELECT status,reason FROM commerce_events WHERE id=$1', [id])).rows[0];
    const intents = async (id: string) => (await owner.query('SELECT 1 FROM outbound_intents WHERE account_id=$1 AND idempotency_key LIKE $2', [accountA, `%commerce:${id}%`])).rowCount;
    const shopOrder = (contactId: string, yes: boolean, when: string) => owner.query(`INSERT INTO orders(account_id,source,contact_id,currency,subtotal_minor,status,
      marketing_opt_in,marketing_opt_in_at,created_at) VALUES($1,'storefront',$2,'INR',100,'new',$3,$4,$4)`, [accountA, contactId, yes, when]);

    it('an opt-out after the order stops the store template, and an older no does not', async () => {
      const later = await customer(), earlier = await customer();
      const stopped = await event('checkout_abandoned', later.phone, true, at(5));
      await event('order_paid', later.phone, false, at(1));
      await run(stopped.eventId);
      expect(await outcome(stopped.eventId)).toEqual({ status: 'skipped', reason: 'no_marketing_consent' });
      expect(await intents(stopped.eventId)).toBe(0);
      expect(meta.send).not.toHaveBeenCalled();

      await event('order_paid', earlier.phone, false, at(5));
      const sent = await event('checkout_abandoned', earlier.phone, true, at(1));
      await run(sent.eventId);
      expect(await outcome(sent.eventId)).toEqual({ status: 'sent', reason: null });
      expect(sentTemplates()).toEqual(['cart_1']);
    });

    it('a newer no in the Bodhinox shop stops it too', async () => {
      const c = await customer();
      const { eventId } = await event('checkout_abandoned', c.phone, true, at(5));
      await shopOrder(c.id, false, at(1));
      await run(eventId);
      expect(await outcome(eventId)).toEqual({ status: 'skipped', reason: 'no_marketing_consent' });
      expect(meta.send).not.toHaveBeenCalled();
    });

    it('a contact who never answered is still sent to, and a newer yes does not undo the event’s own no', async () => {
      const silent = await customer(), refused = await customer();
      const unknown = await event('checkout_abandoned', silent.phone, null);
      await run(unknown.eventId);
      expect(await outcome(unknown.eventId)).toEqual({ status: 'sent', reason: null });
      const no = await event('checkout_abandoned', refused.phone, null);
      await owner.query('UPDATE commerce_events SET marketing_consent=false WHERE id=$1', [no.eventId]);
      await shopOrder(refused.id, true, new Date(Date.now() + 60_000).toISOString());
      await run(no.eventId);
      expect(await outcome(no.eventId)).toEqual({ status: 'skipped', reason: 'no_marketing_consent' });
    });

    it('an order message with a utility template still goes out', async () => {
      await owner.query("INSERT INTO message_templates(account_id,user_id,name,body_text,status,category,language) VALUES($1,$2,'paid_note','Paid','APPROVED','Utility','en')", [accountA, adminA]);
      await owner.query("INSERT INTO commerce_event_rules(account_id,source,event,enabled,template_name,template_language) VALUES($1,'shopify','order_paid',true,'paid_note','en')", [accountA]);
      try {
        const c = await customer();
        const { eventId } = await event('order_paid', c.phone, true, at(5));
        await shopOrder(c.id, false, at(1));
        await run(eventId);
        expect(await outcome(eventId)).toEqual({ status: 'sent', reason: null });
        expect(sentTemplates()).toEqual(['paid_note']);
      } finally {
        await owner.query("DELETE FROM commerce_event_rules WHERE account_id=$1 AND event='order_paid'", [accountA]);
      }
    });

    it('stops reminder 2, and an opt-out keeps its own reason', async () => {
      const c = await customer(), optedOut = await customer();
      const { eventId } = await event('checkout_abandoned', c.phone, true, at(5));
      await run(eventId);
      await shopOrder(c.id, false, at(1));
      await run(eventId, 2);
      expect(await result(eventId)).toEqual([[2, 'skipped', 'no_marketing_consent']]);
      expect(sentTemplates()).toEqual(['cart_1']);
      const other = await event('checkout_abandoned', optedOut.phone, true, at(5));
      await owner.query('UPDATE contacts SET opted_out_at=now() WHERE id=$1', [optedOut.id]);
      await run(other.eventId);
      expect(await outcome(other.eventId)).toEqual({ status: 'skipped', reason: 'contact_opted_out' });
    });

    it('a no given to another workspace by the same phone changes nothing here', async () => {
      const c = await customer();
      const { eventId } = await event('checkout_abandoned', c.phone, true, at(5));
      expect((await event('order_paid', c.phone, false, at(1), accountB)).contactId).not.toBe(c.id);
      await run(eventId);
      expect(await outcome(eventId)).toEqual({ status: 'sent', reason: null });
    });
  });

  it.each(['shopify', 'woocommerce'] as const)('stops a %s series when the customer orders with another token, but not for an older order', async (source) => {
    const orderEvent = (contactId: string, event: string, orderId: string, at: string) => owner.query(`INSERT INTO commerce_events(account_id,source,event,external_id,dedupe_key,contact_id,payload,created_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,now()+$8::interval)`, [accountA, source, event, orderId, `${source}:${orderId}:${event}`, contactId, JSON.stringify({ checkout_token: randomUUID() }), at]);
    const { id, contactId } = await checkout(source), old = randomUUID();
    await run(id);
    // Ordered before this cart, paid and sent after it.
    await orderEvent(contactId, 'order_created', old, '-2 days');
    await orderEvent(contactId, 'order_fulfilled', old, '0');
    await run(id, 2);
    expect(await result(id)).toEqual([[2, 'sent', null], [3, 'scheduled', null]]);
    await orderEvent(contactId, 'order_created', randomUUID(), '0');
    await run(id, 3);
    expect(await result(id)).toEqual([[2, 'sent', null], [3, 'skipped', 'checkout_completed']]);
    expect(sentTemplates()).toEqual(['cart_1', 'cart_2']);
  });

  it('Shopify: a newer checkout of the same customer ends the older one’s reminders; both first messages still go', async () => {
    // Reminder 2 of the older one is waiting when the newer checkout arrives.
    const first = await checkout();
    await run(first.id);
    const second = await checkout('shopify', first.phone);
    expect(second.contactId).toBe(first.contactId);
    expect(await result(first.id)).toEqual([[2, 'skipped', 'newer_cart']]);
    // The older one's first message goes out after a newer checkout arrived: it starts no series.
    const third = await checkout('shopify', first.phone);
    await run(second.id);
    expect(await result(second.id)).toEqual([]);
    await run(third.id);
    for (const step of [2, 3]) { await run(first.id, step); await run(second.id, step); await run(third.id, step); }
    expect(sentTemplates()).toEqual(['cart_1', 'cart_1', 'cart_1', 'cart_2', 'cart_3']);
    expect(await result(third.id)).toEqual([[2, 'sent', null], [3, 'sent', null]]);
    // Another customer's reminder is not touched, and with the switch off nothing is.
    const other = await checkout();
    await run(other.id);
    vi.stubEnv('COMMERCE_FOLLOWUPS_ENABLED', '');
    await checkout('shopify', other.phone);
    expect(await result(other.id)).toEqual([[2, 'scheduled', null]]);
  });

  it('a newer checkout that arrives while the older one’s message is being sent waits, and one series is left', async () => {
    const first = await checkout();
    let newer: Promise<{ id: string }> | undefined;
    meta.send.mockImplementationOnce(async () => { newer = checkout('shopify', first.phone); await newer; return { whatsapp_message_id: 'wamid.x' }; });
    await run(first.id);
    expect(await result(first.id)).toEqual([]);
    await run((await newer!).id);
    expect(await result((await newer!).id)).toEqual([[2, 'scheduled', null]]);
  });

  it.each(['shopify', 'woocommerce'] as const)('%s: switching the message off ends the waiting reminders for good', async (source) => {
    const { id } = await checkout(source), other = await checkout(source === 'shopify' ? 'woocommerce' : 'shopify');
    for (const event of [id, other.id]) await run(event);
    const unclear = await checkout(source);
    await run(unclear.id);
    await owner.query("UPDATE commerce_event_followups SET reason='outcome_unknown' WHERE event_id=$1", [unclear.id]);
    await owner.query("UPDATE commerce_event_rules SET enabled=false WHERE account_id=$1 AND source=$2", [accountA, source]);
    await stopRemindersOfRule(accountA, source, 'order_paid');
    expect(await result(id)).toEqual([[2, 'scheduled', null]]);
    await stopRemindersOfRule(accountA, source, 'checkout_abandoned');
    await owner.query('UPDATE commerce_event_rules SET enabled=true WHERE account_id=$1', [accountA]);
    meta.send.mockClear();
    await run(id, 2);
    expect(meta.send).not.toHaveBeenCalled();
    expect(await result(id)).toEqual([[2, 'skipped', 'rule_disabled']]);
    expect(await result(unclear.id)).toEqual([[2, 'scheduled', 'rule_disabled']]);
    expect(await result(other.id)).toEqual([[2, 'scheduled', null]]);
  });

  it('uninstalling Shopify ends the waiting reminders, also when a later install switches the message on again', async () => {
    await owner.query("INSERT INTO shopify_stores(account_id,shop_domain,access_token_enc,scopes) VALUES($1,$2,'x','read_orders')", [accountA, `series-${seed}.myshopify.com`]);
    const { id } = await checkout();
    await run(id);
    expect(await withTenant(asWorker(), (tx) => stopShopifyStore(tx, accountA), getWorkerPrisma())).toBe(true);
    expect(await result(id)).toEqual([[2, 'skipped', 'store_disconnected']]);
    await owner.query('UPDATE commerce_event_rules SET enabled=true WHERE account_id=$1', [accountA]);
    await run(id, 2);
    expect(sentTemplates()).toEqual(['cart_1']);
  });

  it('keeps Shopify’s first message as it was: only an order of the same checkout stops it', async () => {
    const { id, contactId } = await checkout();
    await owner.query("INSERT INTO commerce_events(account_id,source,event,external_id,dedupe_key,contact_id) VALUES($1,'shopify','order_created',$2,$2,$3)", [accountA, randomUUID(), contactId]);
    await run(id);
    expect(sentTemplates()).toEqual(['cart_1']);
  });

  it('ends the series when WhatsApp refuses a step', async () => {
    const { id } = await checkout();
    await run(id);
    meta.send.mockRejectedValueOnce(new MetaApiError('refused', { httpStatus: 400 } as never));
    await run(id, 2);
    expect(await result(id)).toEqual([[2, 'failed', 'provider_rejected']]);
    expect(await jobs(id)).toHaveLength(2);
  });

  it('never repeats an unclear step by itself; an admin decides in Needs review', async () => {
    const admin = as(adminA, 'admin');
    const unclear = async () => {
      const event = await checkout();
      await run(event.id);
      meta.send.mockRejectedValueOnce(new Error('socket hang up'));
      await expect(run(event.id, 2)).rejects.toThrow(UncertainDispatchError);
      await expect(run(event.id, 2)).rejects.toThrow(UncertainDispatchError);
      expect(meta.send).toHaveBeenCalledTimes(2);
      expect(await result(event.id)).toEqual([[2, 'scheduled', 'outcome_unknown']]);
      const [intent] = (await owner.query("SELECT id FROM outbound_intents WHERE account_id=$1 AND idempotency_key=$2", [accountA, `${accountA}:${followupKey(event.id, 2)}`])).rows;
      const item = (await listNeedsReview(admin, { kind: 'store_event' })).items.find((i) => i.id === intent.id);
      expect(item).toMatchObject({ kind: 'store_event', reason: 'outcome_unknown', contact: { id: event.contactId }, can_send_again: true });
      return { ...event, intentId: intent.id as string };
    };

    const again = await unclear();
    await owner.query("UPDATE jobs SET status='failed' WHERE dedupe_key=$1", [followupKey(again.id, 2)]);
    expect(await resolveNeedsReview(admin, again.intentId, 'send_again')).toMatchObject({ requeued: true });
    const [copy] = (await owner.query('SELECT payload FROM jobs WHERE dedupe_key=$1', [`needs-review:${again.intentId}`])).rows;
    expect(copy.payload).toEqual({ eventId: again.id, step: 2 });
    await handleCommerceEventJob(accountA, copy.payload);
    await handleCommerceEventJob(accountA, copy.payload);
    expect(sentTemplates()).toEqual(['cart_1', 'cart_2', 'cart_2']);
    expect(await result(again.id)).toEqual([[2, 'sent', null], [3, 'scheduled', null]]);

    meta.send.mockClear();
    const was = await unclear();
    expect(await resolveNeedsReview(admin, was.intentId, 'was_sent')).toMatchObject({ requeued: false });
    // The step is settled by its job, which sends nothing and queues the next one; the event itself stays as it was.
    const [confirmed] = (await owner.query('SELECT payload FROM jobs WHERE dedupe_key=$1', [`needs-review:${was.intentId}`])).rows;
    expect(confirmed.payload).toEqual({ eventId: was.id, step: 2 });
    await handleCommerceEventJob(accountA, confirmed.payload);
    await handleCommerceEventJob(accountA, confirmed.payload);
    expect(meta.send).toHaveBeenCalledTimes(2);
    expect(await result(was.id)).toEqual([[2, 'sent', null], [3, 'scheduled', null]]);
    expect((await owner.query('SELECT status,resolved_at FROM commerce_events WHERE id=$1', [was.id])).rows[0]).toEqual({ status: 'sent', resolved_at: null });
  });

  describe('a series stopped while a reminder is unclear', () => {
    const admin = as(adminA, 'admin');
    /** Reminder `step` of a new checkout went out with an unclear outcome, and its job is finished. */
    const unclear = async (step = 2) => {
      const event = await checkout();
      for (let s = 1; s < step; s++) await run(event.id, s === 1 ? undefined : s);
      meta.send.mockRejectedValueOnce(new Error('socket hang up'));
      await expect(run(event.id, step === 1 ? undefined : step)).rejects.toThrow(UncertainDispatchError);
      const key = step === 1 ? `commerce:${event.id}` : followupKey(event.id, step);
      await owner.query("UPDATE jobs SET status='failed' WHERE dedupe_key=$1", [key]);
      const intent = (await owner.query('SELECT id FROM outbound_intents WHERE idempotency_key=$1', [`${accountA}:${key}`])).rows[0].id as string;
      meta.send.mockClear();
      return { ...event, intent };
    };
    const reviewed = async (intent: string) => handleCommerceEventJob(accountA,
      (await owner.query('SELECT payload FROM jobs WHERE dedupe_key=$1', [`needs-review:${intent}`])).rows[0].payload);
    const switchOn = () => owner.query(`INSERT INTO commerce_event_rules(account_id,source,event,enabled,template_name,template_language,followups)
      VALUES($1,'shopify','checkout_abandoned',true,'cart_1','en',$2) ON CONFLICT(account_id,source,event) DO UPDATE SET enabled=true`, [accountA, JSON.stringify(STEPS)]);
    const uninstall = async () => {
      await owner.query(`INSERT INTO shopify_stores(account_id,shop_domain,access_token_enc,scopes) VALUES($1,$2,'x','read_orders')
        ON CONFLICT DO NOTHING`, [accountA, `series-${seed}.myshopify.com`]);
      await owner.query("UPDATE shopify_stores SET uninstalled_at=NULL,access_token_enc='x' WHERE account_id=$1", [accountA]);
      expect(await withTenant(asWorker(), (tx) => stopShopifyStore(tx, accountA), getWorkerPrisma())).toBe(true);
      await switchOn();
    };
    // Each stop is over again by the time the admin answers, so only the remembered stop can end the series.
    const stops: [string, string, (event: { phone: string }) => Promise<unknown>][] = [
      ['a newer checkout', 'newer_cart', async ({ phone }) => {
        await owner.query("UPDATE commerce_events SET status='failed' WHERE id=$1", [(await checkout('shopify', phone)).id]);
      }],
      ['the message switched off', 'rule_disabled', async () => {
        await owner.query("UPDATE commerce_event_rules SET enabled=false WHERE account_id=$1 AND source='shopify'", [accountA]);
        await stopRemindersOfRule(accountA, 'shopify', 'checkout_abandoned');
        await switchOn();
      }],
      ['the message deleted', 'rule_disabled', async () => {
        await withTenant(admin, (tx) => deleteCommerceRule(tx, accountA, 'shopify', 'checkout_abandoned'));
        await stopRemindersOfRule(accountA, 'shopify', 'checkout_abandoned');
        await switchOn();
      }],
      ['Shopify uninstalled', 'store_disconnected', uninstall],
    ];

    it.each(stops)('%s: "It was sent" settles the step and queues nothing, "Send again" sends nothing', async (_name, reason, stop) => {
      for (const stopFirst of [true, false]) {
        const sent = await unclear(), again = await unclear();
        const answer = async () => {
          await resolveNeedsReview(admin, sent.intent, 'was_sent');
          await resolveNeedsReview(admin, again.intent, 'send_again');
        };
        if (!stopFirst) await answer();
        for (const event of [sent, again]) await stop(event);
        for (const event of [sent, again]) expect(await result(event.id)).toEqual([[2, 'scheduled', reason]]);
        // The first job delivered once more keeps the stop.
        if (stopFirst) await expect(run(sent.id, 2)).rejects.toThrow(UncertainDispatchError);
        if (stopFirst) await answer();
        for (const event of [sent, again]) { await reviewed(event.intent); await reviewed(event.intent); }
        expect(await result(sent.id)).toEqual([[2, 'sent', null]]);
        expect(await result(again.id)).toEqual([[2, 'skipped', reason]]);
        expect(await jobs(sent.id)).toHaveLength(3); // messages 1 and 2, and the review's own
        expect(meta.send).not.toHaveBeenCalled();
      }
    });

    it('a stop between "It was sent" and reminder 3 ends it, and an unclear reminder 3 can be stopped too', async () => {
      const event = await unclear();
      await resolveNeedsReview(admin, event.intent, 'was_sent');
      await reviewed(event.intent);
      expect(await result(event.id)).toEqual([[2, 'sent', null], [3, 'scheduled', null]]);
      await uninstall();
      await run(event.id, 3);
      expect(await result(event.id)).toEqual([[2, 'sent', null], [3, 'skipped', 'store_disconnected']]);
      expect(meta.send).not.toHaveBeenCalled();
      const last = await unclear(3);
      await uninstall();
      await resolveNeedsReview(admin, last.intent, 'send_again');
      await reviewed(last.intent);
      expect(await result(last.id)).toEqual([[2, 'sent', null], [3, 'skipped', 'store_disconnected']]);
      expect(meta.send).not.toHaveBeenCalled();
    });

    it('a stop while "Send again" is sending queues no reminder 3', async () => {
      const event = await unclear();
      await resolveNeedsReview(admin, event.intent, 'send_again');
      meta.send.mockImplementationOnce(async () => { await uninstall(); return { whatsapp_message_id: 'wamid.x' }; });
      await reviewed(event.intent);
      expect(meta.send).toHaveBeenCalledTimes(1);
      expect(await result(event.id)).toEqual([[2, 'sent', null]]);
    });

    it('an unclear first message: uninstalling ends the series, switching the message off and on does not', async () => {
      const stopped = await unclear(1);
      await uninstall();
      const kept = await unclear(1);
      await stops[1][2](kept);
      for (const event of [stopped, kept]) {
        await resolveNeedsReview(admin, event.intent, 'send_again');
        await reviewed(event.intent);
      }
      expect(meta.send).toHaveBeenCalledTimes(1);
      expect((await owner.query('SELECT status,reason FROM commerce_events WHERE id=$1', [stopped.id])).rows).toEqual([{ status: 'skipped', reason: 'store_disconnected' }]);
      expect(await result(kept.id)).toEqual([[2, 'scheduled', null]]);
    });

    it.each([1, 2])('Shopify uninstalled while message %i is being sent and ends unclear: "Send again" sends nothing', async (step) => {
      const event = await checkout(), key = step === 1 ? `commerce:${event.id}` : followupKey(event.id, step);
      if (step === 2) await run(event.id);
      meta.send.mockImplementationOnce(async () => { await uninstall(); throw new Error('socket hang up'); });
      await expect(run(event.id, step === 1 ? undefined : step)).rejects.toThrow(UncertainDispatchError);
      await owner.query("UPDATE jobs SET status='failed' WHERE dedupe_key=$1", [key]);
      expect(await result(event.id)).toEqual([[2, step === 1 ? 'skipped' : 'scheduled', 'store_disconnected']]);
      const intent = (await owner.query('SELECT id FROM outbound_intents WHERE idempotency_key=$1', [`${accountA}:${key}`])).rows[0].id as string;
      meta.send.mockClear();
      await resolveNeedsReview(admin, intent, 'send_again');
      await reviewed(intent);
      expect(meta.send).not.toHaveBeenCalled();
      expect(await result(event.id)).toEqual([[2, 'skipped', 'store_disconnected']]);
    });

    it.each(['while it is being sent', 'once it is unclear'])('an order message: Shopify uninstalled %s, "Send again" sends nothing', async (when) => {
      const during = when === 'while it is being sent';
      await owner.query("INSERT INTO commerce_event_rules(account_id,source,event,enabled,template_name,template_language) VALUES($1,'shopify','order_created',true,'cart_1','en') ON CONFLICT DO NOTHING", [accountA]);
      const { eventId: id } = await withTenant(asWorker(), (tx) => recordCommerceEvent(tx, {
        accountId: accountA, source: 'shopify', event: 'order_created', dedupeKey: `order:${randomUUID()}`, phone: `+9196${seed}${n++}`.padEnd(13, '0'), marketingConsent: true, payload: {},
      }), getWorkerPrisma());
      meta.send.mockImplementationOnce(async () => { if (during) await uninstall(); throw new Error('socket hang up'); });
      await expect(run(id)).rejects.toThrow(UncertainDispatchError);
      if (!during) await uninstall();
      await owner.query("UPDATE commerce_event_rules SET enabled=true WHERE account_id=$1 AND event='order_created'", [accountA]);
      await owner.query("UPDATE jobs SET status='failed' WHERE dedupe_key=$1", [`commerce:${id}`]);
      const intent = (await owner.query('SELECT id FROM outbound_intents WHERE idempotency_key=$1', [`${accountA}:commerce:${id}`])).rows[0].id as string;
      meta.send.mockClear();
      await resolveNeedsReview(admin, intent, 'send_again');
      await reviewed(intent);
      expect(meta.send).not.toHaveBeenCalled();
      expect((await owner.query('SELECT status,reason FROM commerce_events WHERE id=$1', [id])).rows).toEqual([{ status: 'skipped', reason: 'store_disconnected' }]);
      await owner.query("DELETE FROM commerce_event_rules WHERE account_id=$1 AND event='order_created'", [accountA]);
    });

    it('a stop and the settling of "It was sent" at the same moment wait for each other', async () => {
      const other = new pg.Client({ connectionString: ownerUrl });
      await other.connect();
      const blocked = async () => {
        for (let i = 0; i < 100; i++) {
          if ((await other.query('SELECT 1 FROM pg_stat_activity WHERE pg_backend_pid()=ANY(pg_blocking_pids(pid))')).rowCount) return;
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        throw new Error('nothing waited');
      };
      const hold = async (id: string) => { await other.query('BEGIN'); await other.query('SELECT 1 FROM commerce_events WHERE id=$1 FOR UPDATE', [id]); };
      try {
        // The settle is first: the stop finds the reminder 3 it added.
        const settled = await unclear();
        await hold(settled.id);
        await other.query("UPDATE commerce_event_followups SET status='sent',reason=NULL WHERE event_id=$1", [settled.id]);
        await other.query('INSERT INTO commerce_event_followups(account_id,event_id,step,scheduled_for) VALUES($1,$2,3,now())', [accountA, settled.id]);
        const stopping = withTenant(asWorker(), (tx) => stopFollowupsTx(tx, accountA, [settled.id], 'cart_emptied'), getWorkerPrisma());
        await blocked();
        await other.query('COMMIT');
        await stopping;
        expect(await result(settled.id)).toEqual([[2, 'sent', null], [3, 'skipped', 'cart_emptied']]);
        // The stop is first: the settle sees it.
        const stopped = await unclear();
        await resolveNeedsReview(admin, stopped.intent, 'was_sent');
        await hold(stopped.id);
        await other.query("UPDATE commerce_event_followups SET reason='cart_emptied' WHERE event_id=$1", [stopped.id]);
        const settling = reviewed(stopped.intent);
        await blocked();
        await other.query('COMMIT');
        await settling;
        expect(await result(stopped.id)).toEqual([[2, 'sent', null]]);
      } finally {
        await other.end();
      }
    });
  });

  it('adds no more reminders when the first message was stopped while it was being sent', async () => {
    const { id } = await checkout();
    meta.send.mockImplementationOnce(async () => {
      await owner.query("UPDATE commerce_events SET status='skipped',reason='cart_emptied' WHERE id=$1", [id]);
      return { whatsapp_message_id: 'wamid.x' };
    });
    await run(id);
    expect(await result(id)).toEqual([]);
  });

  it('switch off: one message as before, also with saved steps', async () => {
    vi.stubEnv('COMMERCE_FOLLOWUPS_ENABLED', '');
    const { id } = await checkout();
    await run(id);
    expect(sentTemplates()).toEqual(['cart_1']);
    expect(await rows(id)).toEqual([]);
    expect(await jobs(id)).toHaveLength(1);
  });

  it('lets only admins save, and only approved templates of this workspace', async () => {
    const save = (tenant: TenantContext, steps: CommerceFollowupStep[], source: 'shopify' | 'woocommerce' = 'shopify') => withTenant(tenant, (tx) => saveFollowups(tx, accountA, source, steps));
    for (const tenant of [as(agentA, 'agent'), as(viewerA, 'viewer'), as(ownerB, 'owner', accountB)]) await expect(save(tenant, [])).rejects.toThrow();
    await expect(save(as(adminA, 'admin'), [{ ...STEPS[0], template_name: 'waiting' }])).rejects.toThrow('template_invalid');
    expect((await withTenant(as(viewerA, 'viewer'), (tx) => getFollowups(tx, accountA, 'shopify')))).toEqual({ rule_exists: true, steps: STEPS });
    expect((await withTenant(as(ownerB, 'owner', accountB), (tx) => getFollowups(tx, accountA, 'shopify')))).toEqual({ rule_exists: false, steps: [] });
    await save(as(adminA, 'admin'), [], 'woocommerce');
    expect((await owner.query("SELECT followups FROM commerce_event_rules WHERE account_id=$1 AND source='woocommerce'", [accountA])).rows[0].followups).toBeNull();
    await expect(owner.query("UPDATE commerce_event_rules SET followups='{}' WHERE account_id=$1", [accountA])).rejects.toThrow(/followups_check/);
  });

  it('keeps the rows inside the workspace and worker-written, and removes them with the event', async () => {
    const { id } = await checkout();
    await run(id);
    const count = (tenant: TenantContext) => withTenant(tenant, (tx) => tx.$queryRaw<unknown[]>`SELECT 1 FROM commerce_event_followups WHERE event_id=${id}::uuid`);
    expect(await count(as(viewerA, 'viewer'))).toHaveLength(1);
    expect(await count(as(ownerB, 'owner', accountB))).toHaveLength(0);
    const writes = [
      (tx: Parameters<Parameters<typeof withTenant>[1]>[0]) => tx.$executeRaw`INSERT INTO commerce_event_followups(event_id,step,scheduled_for) VALUES(${id}::uuid,3,now())`,
      (tx: Parameters<Parameters<typeof withTenant>[1]>[0]) => tx.$executeRaw`UPDATE commerce_event_followups SET status='sent' WHERE event_id=${id}::uuid`,
      (tx: Parameters<Parameters<typeof withTenant>[1]>[0]) => tx.$executeRaw`DELETE FROM commerce_event_followups WHERE event_id=${id}::uuid`,
    ];
    for (const write of writes) await expect(withTenant(as(adminA, 'admin'), write)).rejects.toThrow(/permission denied/);
    // A worker scoped to A cannot write for B, and B's scope cannot point at A's event.
    await expect(withTenant(asWorker(), (tx) => tx.$executeRaw`INSERT INTO commerce_event_followups(account_id,event_id,step,scheduled_for)
      VALUES(${accountB}::uuid,${id}::uuid,3,now())`, getWorkerPrisma())).rejects.toThrow(/row-level security/);
    await expect(withTenant(asWorker(accountB), (tx) => tx.$executeRaw`INSERT INTO commerce_event_followups(event_id,step,scheduled_for)
      VALUES(${id}::uuid,3,now())`, getWorkerPrisma())).rejects.toThrow(/foreign key/);
    await owner.query('DELETE FROM commerce_events WHERE id=$1', [id]);
    expect(await rows(id)).toEqual([]);
  });
});
