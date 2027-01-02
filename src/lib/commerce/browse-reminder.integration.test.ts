import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// v1.4-b on PostgreSQL: a signed-in buyer's product view is recorded and queues one reminder; the reminder goes once, only while
// every rule allows it, and an unclear send is never repeated. Meta is never called: the engine senders are fakes.
const sends = vi.hoisted(() => ({ text: vi.fn(), template: vi.fn(), auditUser: vi.fn() }));
vi.mock('@/lib/automations/meta-send', () => ({
  engineSendText: sends.text, engineSendTemplate: sends.template, engineSendInteractive: vi.fn(),
}));
vi.mock('@/lib/api/v1/contacts', async (original) => ({
  ...(await original<typeof import('@/lib/api/v1/contacts')>()), resolveAuditUserId: sends.auditUser,
}));

import { POST as viewRoute } from '@/app/s/[handle]/account/api/view/route';
import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { resolveNeedsReview } from '@/lib/needs-review/review';
import { WorkspaceSuspendedError } from '@/lib/billing/suspension';
import { BotRepliesPausedError } from '@/lib/whatsapp/bot-pause-error';
import { MetaApiError } from '@/lib/whatsapp/meta-api';
import { browseDay, browseIntentKey, browseSubjectKey } from './browse-reminder';
import { handleBrowseReminderJob } from './browse-reminder-jobs';
import { getBrowseSettings, saveBrowseSettings, saveCartSeries } from './marketing-settings';
import { CUSTOMER_COOKIE } from './shop-customer-cookie';
import { issueSessionTx, updateCartTx } from './storefront';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
const authUrl = process.env.TEST_AUTH_DATABASE_URL || configured?.AUTH_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;
if (authUrl) process.env.AUTH_DATABASE_URL = authUrl;
process.env.APP_URL ??= 'https://app.example.test';
const ORIGIN = new URL(process.env.APP_URL).origin;

const account = randomUUID(), other = randomUUID(), owner = randomUUID(), admin = randomUUID(), agent = randomUUID();
const handle = `br-${account.slice(0, 8)}`, otherHandle = `br-${other.slice(0, 8)}`;
const product = randomUUID(), second = randomUUID(), draft = randomUUID(), theirs = randomUUID(), variant = randomUUID(), number = randomUUID();
const asAdmin: TenantContext & { userId: string } = { accountId: account, userId: admin, role: 'admin' };
const asAgent: TenantContext & { userId: string } = { accountId: account, userId: agent, role: 'agent' };
const TEMPLATE = { name: 'browse_one', language: 'en' };
let db: pg.Client;
let phone = 0, ip = 0;

const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await db.query(sql, values)).rows as T[];
const worker = <T,>(fn: (tx: TenantTransaction) => Promise<T>, accountId = account) => withTenant({ accountId, role: 'owner' }, fn, getWorkerPrisma());
const app = <T,>(ctx: TenantContext, fn: (tx: TenantTransaction) => Promise<T>) => withTenant(ctx, fn, getPrisma());

/** A buyer who opted in to marketing and last wrote two days ago (a minute ago with `open`). */
async function buyer({ open = false, optedIn = true } = {}) {
  const contactId = randomUUID(), token = randomBytes(32).toString('base64url');
  await q(`INSERT INTO contacts(id,account_id,user_id,name,phone,opted_in_at) VALUES($1,$2,$3,'Asha',$4,CASE WHEN $5 THEN now() END)`,
    [contactId, account, owner, `+14157${String(++phone).padStart(6, '0')}`, optedIn]);
  const [{ id }] = await q<{ id: string }>('INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id) VALUES($1,$2,$3,$4) RETURNING id',
    [account, owner, contactId, number]);
  await q(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,created_at)
    VALUES($1,$2,'customer','text','hi', now() - $3::interval)`, [account, id, open ? '1 minute' : '2 days']);
  await q("INSERT INTO shop_customer_sessions(account_id,contact_id,token_hash,expires_at) VALUES($1,$2,$3,now() + interval '30 days')",
    [account, contactId, createHash('sha256').update(token).digest('hex')]);
  return { contactId, conversationId: id, cookie: `${CUSTOMER_COOKIE}=${token}` };
}
/** A buyer with one view, two hours old. */
async function viewer(options: Parameters<typeof buyer>[0] & { productId?: string } = {}) {
  const b = await buyer(options);
  await q("INSERT INTO shop_product_views(account_id,contact_id,product_id,viewed_at) VALUES($1,$2,$3,now() - interval '2 hours')",
    [account, b.contactId, options.productId ?? product]);
  return b;
}
const view = (cookie: string | null, body: unknown, at = handle) => viewRoute(new Request(`${ORIGIN}/s/x/account/api/view`, {
  method: 'POST', body: JSON.stringify(body),
  headers: { 'content-type': 'application/json', origin: ORIGIN, 'x-forwarded-for': `198.51.100.${(ip++ % 200) + 1}`, ...(cookie ? { cookie } : {}) },
}), { params: Promise.resolve({ handle: at }) });
const viewsOf = (contactId: string) => q<{ product_id: string; cart: boolean }>(
  'SELECT product_id, cart_seen_at IS NOT NULL AS cart FROM shop_product_views WHERE contact_id=$1 ORDER BY viewed_at', [contactId]);
const jobsOf = (contactId: string) => q<{ payload: unknown; dedupe_key: string; minutes: number }>(
  `SELECT payload, dedupe_key, (extract(epoch FROM run_at - now()) / 60)::float AS minutes FROM jobs
    WHERE type='commerce.browse_reminder' AND payload->>'contactId'=$1`, [contactId]);
const keyOf = (contactId: string, day = browseDay(new Date())) => browseSubjectKey(contactId, day);
const run = (contactId: string, day?: string) => handleBrowseReminderJob(account, { contactId, key: keyOf(contactId, day) });
const rowsOf = (contactId: string) => q<{ status: string; reason: string | null }>('SELECT status, reason FROM contact_nudges WHERE contact_id=$1 ORDER BY created_at', [contactId]);
const earlier = (contactId: string, status: string, days: number) => q(`INSERT INTO contact_nudges(account_id,contact_id,kind,subject_key,status,created_at)
  VALUES($1,$2,'browse_reminder',$3,$4,now() - make_interval(days => $5))`, [account, contactId, `${contactId}:20200101`, status, days]);
const sent = () => sends.text.mock.calls.length + sends.template.mock.calls.length;

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('browse reminders on PostgreSQL (v1.4-b)', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await q<{ name: string }>('SELECT current_database() AS name'))[0].name)) throw new Error('Requires an isolated test database');
    const role = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (role[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Browse', 'test-only-hash' FROM unnest($1::uuid[]) x",
      [[owner, admin, agent]]);
    for (const [id, shop] of [[account, handle], [other, otherHandle]]) {
      await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Browse',$2)", [id, owner]);
      await q("INSERT INTO account_subscriptions(account_id,plan_id) VALUES($1,'basic')", [id]);
      await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner')", [id, owner]);
      await q("INSERT INTO commerce_settings(account_id,currency,default_tax_rate_bps,checkout_enabled) VALUES($1,'INR',1800,true)", [id]);
      await q("INSERT INTO shop_storefronts(account_id,handle,published,template) VALUES($1,$2,true,'wellness')", [id, shop]);
      await q("INSERT INTO shop_marketing_settings(account_id,browse_reminder_enabled) VALUES($1,true)", [id]);
    }
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'admin'),($1,$3,'agent')", [account, admin, agent]);
    await q(`INSERT INTO whatsapp_config(id,account_id,user_id,phone_number_id,access_token,status,is_default)
      VALUES($1,$2,$3,$4,'test-token','connected',true)`, [number, account, owner, `pn-${account}`]);
    for (const [id, ac, name, status] of [[product, account, 'Tulsi drops', 'published'], [second, account, 'Neem soap', 'published'],
      [draft, account, 'Hidden', 'draft'], [theirs, other, 'Theirs', 'published']])
      await q('INSERT INTO shop_products(id,account_id,name,status,content_reviewed_at) VALUES($1,$2,$3,$4,now())', [id, ac, name, status]);
    await q("INSERT INTO shop_variants(id,account_id,product_id,sku,price_minor) VALUES($1,$2,$3,'TUL-60',50000)", [variant, account, product]);
    await q('INSERT INTO inventory_levels(account_id,variant_id,on_hand) VALUES($1,$2,1000)', [account, variant]);
    for (const [ac, name, category, body] of [[account, 'browse_one', 'Marketing', 'Hi {{1}}, still like {{2}}? {{3}}'],
      [account, 'browse_four', 'Marketing', '{{1}} {{2}} {{3}} {{4}}'], [account, 'browse_utility', 'Utility', 'Hi {{1}}'], [other, 'browse_theirs', 'Marketing', 'Hi']])
      await q(`INSERT INTO message_templates(account_id,user_id,name,language,category,status,body_text) VALUES($1,$2,$3,'en',$4,'APPROVED',$5)`,
        [ac, owner, name, category, body]);
  });

  beforeEach(async () => {
    vi.stubEnv('BROWSE_REMINDER_ENABLED', 'true');
    sends.text.mockReset().mockResolvedValue({ whatsapp_message_id: 'wamid.text' });
    sends.template.mockReset().mockResolvedValue({ whatsapp_message_id: 'wamid.template' });
    sends.auditUser.mockReset().mockResolvedValue(owner);
    await saveBrowseSettings(asAdmin, { enabled: true, delay_minutes: 120, template: TEMPLATE });
  });
  afterEach(() => vi.unstubAllEnvs());

  afterAll(async () => {
    if (db) {
      await q('DELETE FROM outbound_intents WHERE account_id=ANY($1::uuid[])', [[account, other]]);
      await q('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[account, other]]);
      await q('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[account, other]]);
      await q('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[owner, admin, agent]]);
      await db.end();
    }
    await disconnectDatabases();
  });

  describe('a product view', () => {
    it('stores nothing for a visitor who is not signed in, or signed in on another shop', async () => {
      const b = await buyer();
      const before = await q('SELECT count(*) FROM shop_product_views');
      for (const [cookie, at] of [[null, handle], [`${CUSTOMER_COOKIE}=${randomBytes(32).toString('base64url')}`, handle], [b.cookie, otherHandle]] as const) {
        const res = await view(cookie, { productId: at === handle ? product : theirs, contactId: b.contactId }, at);
        expect([res.status, await res.json()]).toEqual([200, { ok: true }]);
      }
      expect(await q('SELECT count(*) FROM shop_product_views')).toEqual(before);
      expect(await jobsOf(b.contactId)).toEqual([]);
    });

    it('records the view once in 30 minutes and queues exactly one job a day, after the store\'s wait', async () => {
      const b = await buyer();
      for (let i = 0; i < 3; i++) expect((await view(b.cookie, { productId: product })).status).toBe(200);
      expect((await view(b.cookie, { productId: second })).status).toBe(200);
      expect(await viewsOf(b.contactId)).toEqual([{ product_id: product, cart: false }, { product_id: second, cart: false }]);
      const jobs = await jobsOf(b.contactId);
      expect(jobs).toHaveLength(1);
      expect(jobs[0]).toMatchObject({ payload: { contactId: b.contactId, key: keyOf(b.contactId) }, dedupe_key: `browse:${keyOf(b.contactId)}` });
      expect(jobs[0].minutes).toBeGreaterThan(118);
      expect(jobs[0].minutes).toBeLessThan(121);
      // Something went in the cart while the page was open.
      await view(b.cookie, { productId: second, cart: true });
      expect((await viewsOf(b.contactId)).map((v) => v.cart)).toEqual([false, true]);
    });

    it('marks the views kept when the cart fills on another page, and stores nothing when there is none', async () => {
      const seen = await viewer(), unseen = await buyer();
      for (const b of [seen, unseen]) expect((await view(b.cookie, { cart: true })).status).toBe(200);
      expect(await viewsOf(seen.contactId)).toEqual([{ product_id: product, cart: true }]);
      expect([await viewsOf(unseen.contactId), await jobsOf(unseen.contactId), await jobsOf(seen.contactId)]).toEqual([[], [], []]);
      expect(await run(seen.contactId)).toBe('has_cart');
      expect((await view(seen.cookie, { cart: false })).status).toBe(404);
    });

    it('stores nothing while the store has reminders off, and is a 404 with the switch off', async () => {
      const b = await buyer();
      await saveBrowseSettings(asAdmin, { enabled: false, delay_minutes: 120, template: TEMPLATE });
      expect((await view(b.cookie, { productId: product })).status).toBe(200);
      vi.stubEnv('BROWSE_REMINDER_ENABLED', '');
      expect((await view(b.cookie, { productId: product })).status).toBe(404);
      expect([await viewsOf(b.contactId), await jobsOf(b.contactId)]).toEqual([[], []]);
    });

    it('refuses another workspace\'s product, a draft and a bad id', async () => {
      const b = await buyer();
      for (const productId of [theirs, draft, 'nope', null]) expect((await view(b.cookie, { productId })).status).toBe(404);
      expect([await viewsOf(b.contactId), await jobsOf(b.contactId)]).toEqual([[], []]);
    });
  });

  describe('the reminder', () => {
    it('goes once as text inside the window, and as the template outside it', async () => {
      const open = await viewer({ open: true }), closed = await viewer();
      const url = `${ORIGIN}/s/${handle}/p/${product}`;
      expect(await run(open.contactId)).toBe('sent');
      expect(await run(open.contactId)).toBeNull();
      expect(sends.text).toHaveBeenCalledTimes(1);
      expect(sends.text.mock.calls[0][0]).toMatchObject({ accountId: account, contactId: open.contactId, conversationId: open.conversationId });
      expect(sends.text.mock.calls[0][0].text).toContain('Tulsi drops');
      expect(sends.text.mock.calls[0][0].text).toContain(url);
      expect(await run(closed.contactId)).toBe('sent');
      expect(sends.template).toHaveBeenCalledTimes(1);
      expect(sends.template.mock.calls[0][0]).toMatchObject({ contactId: closed.contactId, templateName: 'browse_one', params: ['Asha', 'Tulsi drops', url] });
      for (const b of [open, closed]) expect(await rowsOf(b.contactId)).toEqual([{ status: 'sent', reason: null }]);
    });

    it('waits from the last view: a buyer who looked again gets it later, once', async () => {
      const b = await viewer();
      // The same product again, 20 minutes after the stored view: the row is refreshed, not ignored.
      await q("UPDATE shop_product_views SET viewed_at=now() - interval '20 minutes' WHERE contact_id=$1", [b.contactId]);
      expect((await view(b.cookie, { productId: product })).status).toBe(200);
      const [{ at }] = await q<{ at: Date }>('SELECT viewed_at AS at FROM shop_product_views WHERE contact_id=$1', [b.contactId]);
      const payload = { contactId: b.contactId, key: keyOf(b.contactId, browseDay(at)) };
      const later = (minutes: number) => new Date(at.getTime() + minutes * 60_000);
      await q("DELETE FROM jobs WHERE payload->>'contactId'=$1", [b.contactId]);
      for (let i = 0; i < 2; i++) expect(await handleBrowseReminderJob(account, payload, later(100))).toBe('moved');
      expect([sent(), await rowsOf(b.contactId)]).toEqual([0, []]);
      const jobs = await jobsOf(b.contactId);
      expect(jobs).toMatchObject([{ payload }]);
      expect(jobs[0].minutes).toBeGreaterThan(118);
      expect(jobs[0].minutes).toBeLessThan(121);
      // Another day's job leaves it to this one.
      expect(await handleBrowseReminderJob(account, { ...payload, key: keyOf(b.contactId, '20200101') }, later(100))).toBeNull();
      expect(await jobsOf(b.contactId)).toHaveLength(1);
      expect(await handleBrowseReminderJob(account, payload, later(120))).toBe('sent');
      expect(await handleBrowseReminderJob(account, payload, later(121))).toBeNull();
      expect(sent()).toBe(1);
    });

    it('is about the product looked at last, also when that one was seen before', async () => {
      const b = await viewer({ open: true });
      const neem = randomUUID();
      await q("INSERT INTO shop_variants(id,account_id,product_id,sku,price_minor) VALUES($1,$2,$3,'NEEM-1',10000)", [neem, account, second]);
      await q('INSERT INTO inventory_levels(account_id,variant_id,on_hand) VALUES($1,$2,1000)', [account, neem]);
      try {
        await q("UPDATE shop_product_views SET viewed_at=now() - interval '20 minutes' WHERE contact_id=$1", [b.contactId]);
        await q("INSERT INTO shop_product_views(account_id,contact_id,product_id,viewed_at) VALUES($1,$2,$3,now() - interval '10 minutes')", [account, b.contactId, second]);
        await view(b.cookie, { productId: product });
        await q("UPDATE shop_product_views SET viewed_at=viewed_at - interval '2 hours' WHERE contact_id=$1", [b.contactId]);
        expect(await run(b.contactId)).toBe('sent');
        expect(sends.text.mock.calls[0][0].text).toContain('Tulsi drops');
      } finally {
        await q('DELETE FROM shop_variants WHERE id=$1', [neem]);
      }
    });

    it('still finds its view after the longest wait a store can set', async () => {
      const b = await viewer();
      await saveBrowseSettings(asAdmin, { enabled: true, delay_minutes: 1440, template: TEMPLATE });
      await q("UPDATE shop_product_views SET viewed_at=now() - interval '24 hours 5 minutes' WHERE contact_id=$1", [b.contactId]);
      expect(await run(b.contactId)).toBe('sent');
    });

    it('is cancelled by a cart or an order', async () => {
      const marked = await viewer(), session = await viewer(), ordered = await viewer();
      await q('UPDATE shop_product_views SET cart_seen_at=now() WHERE contact_id=$1', [marked.contactId]);
      const sessionId = randomUUID();
      await worker((tx) => issueSessionTx(tx, account, { sessionId, contactId: session.contactId, conversationId: null, whatsappConfigId: null,
        purpose: 'shop', source: 'shop', orderId: null, ttlHours: 24, createdBy: null }));
      await worker((tx) => updateCartTx(tx, account, sessionId, { expectedVersion: 1, lines: [{ variantId: variant, qty: 1 }] }));
      await q("INSERT INTO orders(account_id,source,contact_id,currency,subtotal_minor,status) VALUES($1,'whatsapp',$2,'INR',100,'new')", [account, ordered.contactId]);
      for (const [b, reason] of [[marked, 'has_cart'], [session, 'has_cart'], [ordered, 'order_placed']] as const) {
        expect(await run(b.contactId)).toBe(reason);
        expect(await rowsOf(b.contactId)).toEqual([{ status: 'skipped', reason }]);
      }
      expect(sent()).toBe(0);
    });

    it('does not go on the day of a recommended product (backlog 357)', async () => {
      const today = await viewer(), before = await viewer();
      for (const [b, hours] of [[today, 1], [before, 25]] as const)
        await q(`INSERT INTO contact_nudges(account_id,contact_id,kind,subject_key,status,created_at,settled_at)
          VALUES($1,$2,'product_pick',$3,'sent',now()-make_interval(hours => $4),now()-make_interval(hours => $4))`, [account, b.contactId, `${b.contactId}:20270101`, hours]);
      expect([await run(today.contactId), await run(before.contactId)]).toEqual(['cooldown', 'sent']);
    });

    it('goes at most once in 7 days, counting an unclear send', async () => {
      const recent = await viewer(), unclear = await viewer(), old = await viewer(), skipped = await viewer(), resent = await viewer();
      await earlier(recent.contactId, 'sent', 6);
      await earlier(unclear.contactId, 'outcome_unknown', 6);
      await earlier(old.contactId, 'sent', 8);
      await earlier(skipped.contactId, 'skipped', 1);
      // Claimed 8 days ago, but an admin's "Send again" went out 2 days ago.
      await earlier(resent.contactId, 'sent', 8);
      await q("UPDATE contact_nudges SET settled_at=now() - interval '2 days' WHERE contact_id=$1", [resent.contactId]);
      expect(await run(resent.contactId)).toBe('cooldown');
      expect(await run(recent.contactId)).toBe('cooldown');
      expect(await run(unclear.contactId)).toBe('cooldown');
      expect(await run(old.contactId)).toBe('sent');
      expect(await run(skipped.contactId)).toBe('sent');
    });

    it('is not sent without consent, or when the contact, chat, store or template does not allow it', async () => {
      const cases: [string, (b: { contactId: string; conversationId: string }) => Promise<unknown>, Parameters<typeof viewer>[0]?][] = [
        ['no_marketing_consent', async () => undefined, { optedIn: false }],
        ['opted_out', (b) => q('UPDATE contacts SET opted_out_at=now() WHERE id=$1', [b.contactId])],
        ['contact_blocked', (b) => q('UPDATE contacts SET blocked_at=now() WHERE id=$1', [b.contactId])],
        ['bot_paused', (b) => q('UPDATE conversations SET bot_paused=true WHERE id=$1', [b.conversationId])],
        ['no_conversation', (b) => q('DELETE FROM conversations WHERE id=$1', [b.conversationId])],
        ['product_unavailable', async () => undefined, { productId: second }],
        ['no_template', () => saveBrowseSettings(asAdmin, { enabled: true, delay_minutes: 120, template: null })],
      ];
      for (const [reason, change, options] of cases) {
        const b = await viewer(options);
        await change(b);
        expect(await run(b.contactId)).toBe(reason);
        expect(await rowsOf(b.contactId)).toEqual([{ status: 'skipped', reason }]);
      }
      await saveBrowseSettings(asAdmin, { enabled: true, delay_minutes: 120, template: TEMPLATE });
      const suspended = await viewer();
      await q("UPDATE account_subscriptions SET status='suspended', suspended_at=now() WHERE account_id=$1", [account]);
      try {
        expect(await run(suspended.contactId)).toBe('workspace_suspended');
      } finally {
        await q("UPDATE account_subscriptions SET status='active', suspended_at=NULL WHERE account_id=$1", [account]);
      }
      expect(sent()).toBe(0);
      // An order placed with the offers box ticked is consent too (long ago, so it does not cancel the reminder).
      const opted = await viewer({ optedIn: false });
      await q(`INSERT INTO orders(account_id,source,contact_id,currency,subtotal_minor,status,marketing_opt_in,created_at)
        VALUES($1,'whatsapp',$2,'INR',100,'new',true,now() - interval '40 days')`, [account, opted.contactId]);
      expect(await run(opted.contactId)).toBe('sent');
    });

    it('takes the newest answer: a later no of an order or the store ends an older yes, and a yes to the store is not enough', async () => {
      const order = (contactId: string, yes: boolean, days: number) => q(`INSERT INTO orders(account_id,source,contact_id,currency,subtotal_minor,status,marketing_opt_in,created_at)
        VALUES($1,'storefront',$2,'INR',100,'new',$3,now() - make_interval(days => $4))`, [account, contactId, yes, days]);
      const store = (contactId: string, yes: boolean, days: number) => q(`INSERT INTO commerce_events(account_id,source,event,dedupe_key,contact_id,marketing_consent,payload)
        VALUES($1,'woocommerce','order_fulfilled',$2,$3,$4,$5)`,
        [account, randomUUID(), contactId, yes, { order_created_at: new Date(Date.now() - days * 86_400_000).toISOString() }]);
      const orderNo = await viewer({ optedIn: false }), storeNo = await viewer({ optedIn: false }), storeYes = await viewer({ optedIn: false });
      await order(orderNo.contactId, true, 40);
      await order(orderNo.contactId, false, 30);
      await order(storeNo.contactId, true, 40);
      await store(storeNo.contactId, false, 30);
      await store(storeYes.contactId, true, 30);
      for (const b of [orderNo, storeNo, storeYes]) expect(await run(b.contactId)).toBe('no_marketing_consent');
      const yesAgain = await viewer({ optedIn: false });
      await order(yesAgain.contactId, false, 40);
      await order(yesAgain.contactId, true, 30);
      expect(await run(yesAgain.contactId)).toBe('sent');
      expect(sent()).toBe(1);
    });

    it('never repeats an unclear send by itself; an admin\'s "Send again" runs it once more', async () => {
      const b = await viewer();
      sends.template.mockRejectedValueOnce(new Error('socket hang up'));
      expect(await run(b.contactId)).toBe('uncertain');
      expect(await run(b.contactId)).toBeNull();
      expect(sends.template).toHaveBeenCalledTimes(1);
      expect(await rowsOf(b.contactId)).toEqual([{ status: 'outcome_unknown', reason: 'uncertain' }]);
      const [{ id }] = await q<{ id: string }>('SELECT id FROM outbound_intents WHERE idempotency_key=$1', [`${account}:${browseIntentKey(keyOf(b.contactId))}`]);
      await resolveNeedsReview(asAdmin, id, 'send_again');
      expect(await run(b.contactId)).toBe('sent');
      expect(await run(b.contactId)).toBeNull();
      expect(sends.template).toHaveBeenCalledTimes(2);
      expect(await rowsOf(b.contactId)).toEqual([{ status: 'sent', reason: null }]);
    });

    it('records a reminder our own checks stopped before WhatsApp was called as not sent', async () => {
      for (const [reason, error] of [['bot_paused', new BotRepliesPausedError()], ['workspace_suspended', new WorkspaceSuspendedError('admin')]] as const) {
        const b = await viewer();
        sends.template.mockReset().mockRejectedValueOnce(error);
        expect([await run(b.contactId), await run(b.contactId)]).toEqual([reason, null]);
        expect(await rowsOf(b.contactId)).toEqual([{ status: 'skipped', reason }]);
        expect(sends.template).toHaveBeenCalledTimes(1);
      }
    });

    it('after "Send again" a reminder stopped while planned, or refused by Meta, stays unclear: the first one may have arrived', async () => {
      for (const refused of [false, true]) {
        const b = await viewer();
        sends.template.mockReset().mockRejectedValueOnce(new Error('socket hang up')).mockRejectedValueOnce(new MetaApiError('Refused', { httpStatus: 400, code: 131000 }));
        expect(await run(b.contactId)).toBe('uncertain');
        const [{ id }] = await q<{ id: string }>('SELECT id FROM outbound_intents WHERE idempotency_key=$1', [`${account}:${browseIntentKey(keyOf(b.contactId))}`]);
        await resolveNeedsReview(asAdmin, id, 'send_again');
        if (!refused) await q('UPDATE conversations SET bot_paused=true WHERE contact_id=$1', [b.contactId]);
        expect(await run(b.contactId)).toBe('uncertain');
        expect(await rowsOf(b.contactId)).toEqual([{ status: 'outcome_unknown', reason: 'uncertain' }]);
        expect(sends.template).toHaveBeenCalledTimes(refused ? 2 : 1);
      }
    });

    it('"It was sent" closes the row as sent through the job, without sending, also with the switch off by then', async () => {
      const b = await viewer();
      sends.template.mockRejectedValueOnce(new Error('socket hang up'));
      expect(await run(b.contactId)).toBe('uncertain');
      const [{ id }] = await q<{ id: string }>('SELECT id FROM outbound_intents WHERE idempotency_key=$1', [`${account}:${browseIntentKey(keyOf(b.contactId))}`]);
      await resolveNeedsReview(asAdmin, id, 'was_sent');
      expect(await q('SELECT type, payload FROM jobs WHERE dedupe_key=$1', [`needs-review:${id}`]))
        .toEqual([{ type: 'commerce.browse_reminder', payload: { contactId: b.contactId, key: keyOf(b.contactId) } }]);
      vi.stubEnv('BROWSE_REMINDER_ENABLED', '');
      expect(await run(b.contactId)).toBe('sent');
      vi.stubEnv('BROWSE_REMINDER_ENABLED', 'true');
      expect(await run(b.contactId)).toBeNull();
      expect(sends.template).toHaveBeenCalledTimes(1);
      expect(await rowsOf(b.contactId)).toEqual([{ status: 'sent', reason: null }]);
    });

    it('records a refusal by WhatsApp as failed and does not retry it', async () => {
      const b = await viewer();
      sends.template.mockRejectedValueOnce(new MetaApiError('limit', { httpStatus: 400, code: 131049 } as never));
      expect(await run(b.contactId)).toBe('provider_rejected');
      expect(await run(b.contactId)).toBeNull();
      expect(sends.template).toHaveBeenCalledTimes(1);
      expect(await rowsOf(b.contactId)).toEqual([{ status: 'failed', reason: 'provider_rejected' }]);
    });

    it('follows the send record after a crash between the claim and the result', async () => {
      for (const [intent, result, status] of [['accepted', 'sent', 'sent'], ['dispatching', 'uncertain', 'outcome_unknown'], ['failed', 'provider_rejected', 'failed']]) {
        const b = await viewer(), key = keyOf(b.contactId);
        await q("INSERT INTO contact_nudges(account_id,contact_id,kind,subject_key) VALUES($1,$2,'browse_reminder',$3)", [account, b.contactId, key]);
        await q("INSERT INTO outbound_intents(account_id,idempotency_key,status,result) VALUES($1,$2,$3,'{}')", [account, `${account}:${browseIntentKey(key)}`, intent]);
        expect(await run(b.contactId)).toBe(result);
        expect((await rowsOf(b.contactId))[0].status).toBe(status);
      }
      expect(sent()).toBe(0);
      // Claimed, but nothing was sent yet: the retry sends once.
      const b = await viewer();
      sends.auditUser.mockRejectedValueOnce(new Error('database down'));
      await expect(run(b.contactId)).rejects.toThrow('database down');
      expect(await rowsOf(b.contactId)).toEqual([{ status: 'pending', reason: null }]);
      expect(await run(b.contactId)).toBe('sent');
      expect(sent()).toBe(1);
    });

    it('does nothing with the switch or the store setting off', async () => {
      const b = await viewer();
      vi.stubEnv('BROWSE_REMINDER_ENABLED', 'TRUE');
      expect(await run(b.contactId)).toBeNull();
      vi.stubEnv('BROWSE_REMINDER_ENABLED', 'true');
      await saveBrowseSettings(asAdmin, { enabled: false, delay_minutes: 120, template: TEMPLATE });
      expect(await run(b.contactId)).toBeNull();
      expect([sent(), await rowsOf(b.contactId)]).toEqual([0, []]);
    });

    it('sends one message when two days\' jobs of one contact run together', async () => {
      const b = await viewer();
      const results = await Promise.all([run(b.contactId, '20270101'), run(b.contactId, '20270102')]);
      expect(results.sort()).toEqual(['cooldown', 'sent']);
      expect(sent()).toBe(1);
    });
  });

  describe('the settings', () => {
    it('are saved by admins, apart from the other marketing settings, with nothing of the template in the audit row', async () => {
      await saveCartSeries(asAdmin, null);
      const saved = await saveBrowseSettings(asAdmin, { enabled: true, delay_minutes: 45, template: { name: 'browse_one', language: 'EN' } });
      expect(saved).toMatchObject({ available: true, enabled: true, delay_minutes: 45, template_name: 'browse_one', template_usable: true });
      expect(await getBrowseSettings(asAgent)).toEqual(saved);
      const [audit] = await q<{ metadata: unknown }>(`SELECT metadata FROM audit_logs WHERE account_id=$1 AND action='commerce.browse_reminder_updated'
        ORDER BY created_at DESC LIMIT 1`, [account]);
      expect(JSON.stringify(audit)).not.toContain('browse_one');
      expect(audit.metadata).toMatchObject({ enabled: true, delay_minutes: 45, has_template: true });
      for (const [name, reason] of [['browse_utility', 'template'], ['browse_theirs', 'template'], ['nope', 'template'], ['browse_four', 'template_variables']])
        await expect(saveBrowseSettings(asAdmin, { enabled: true, delay_minutes: 60, template: { name, language: 'en' } }))
          .rejects.toMatchObject({ code: 'invalid', detail: { field: 'template', reason } });
      await expect(saveBrowseSettings(asAgent, { enabled: false, delay_minutes: 60, template: null })).rejects.toThrow();
      expect(await getBrowseSettings(asAgent)).toEqual(saved);
      vi.stubEnv('BROWSE_REMINDER_ENABLED', '');
      expect(await getBrowseSettings(asAdmin)).toEqual({ available: false });
    });
  });

  it('[TEN-01] keeps browsing history from staff, and both tables inside their workspace', async () => {
    const b = await viewer();
    expect(await run(b.contactId)).toBe('sent');
    const elsewhere: TenantContext = { accountId: other, userId: owner, role: 'owner' };
    for (const ctx of [asAdmin, asAgent]) {
      await expect(app(ctx, (tx) => tx.$queryRaw`SELECT 1 FROM shop_product_views`)).rejects.toThrow(/permission denied/);
      await expect(app(ctx, (tx) => tx.$executeRaw`UPDATE contact_nudges SET status='sent'`)).rejects.toThrow(/permission denied/);
      await expect(app(ctx, (tx) => tx.$executeRaw`INSERT INTO contact_nudges(contact_id,kind,subject_key) VALUES(${b.contactId}::uuid,'x','x')`))
        .rejects.toThrow(/permission denied/);
      expect(await app(ctx, (tx) => tx.$queryRaw`SELECT status FROM contact_nudges WHERE contact_id=${b.contactId}::uuid`)).toEqual([{ status: 'sent' }]);
    }
    expect(await app(elsewhere, (tx) => tx.$queryRaw`SELECT id FROM contact_nudges`)).toEqual([]);
    expect(await worker((tx) => tx.$queryRaw`SELECT id FROM contact_nudges`, other)).toEqual([]);
    expect(await worker((tx) => tx.$queryRaw`SELECT id FROM shop_product_views`, other)).toEqual([]);
    // Deleting the contact removes both.
    await q('DELETE FROM contacts WHERE id=$1', [b.contactId]);
    expect([await viewsOf(b.contactId), await rowsOf(b.contactId)]).toEqual([[], []]);
  });
});
