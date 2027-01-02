import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// v1.4-j on PostgreSQL: who the daily scan finds, the checks at send time, one message per last order and per 90 days, unclear sends,
// the code, the settings and tenancy. Meta is never called: the engine senders are fakes.
const sends = vi.hoisted(() => ({ text: vi.fn(), template: vi.fn(), auditUser: vi.fn(), beforeChat: vi.fn() }));
vi.mock('@/lib/automations/meta-send', () => ({
  engineSendText: sends.text, engineSendTemplate: sends.template, engineSendInteractive: vi.fn(),
}));
vi.mock('@/lib/api/v1/contacts', async (original) => ({
  ...(await original<typeof import('@/lib/api/v1/contacts')>()), resolveAuditUserId: sends.auditUser,
}));

vi.mock('./contact-marketing-consent', async (original) => {
  const real = await original<typeof import('./contact-marketing-consent')>();
  // Between the plan and the send.
  return { ...real, resolveBuyerConversation: async (...args: Parameters<typeof real.resolveBuyerConversation>) => {
    await sends.beforeChat();
    return real.resolveBuyerConversation(...args);
  } };
});

import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { mergeContacts } from '@/lib/contacts/merge';
import { listNeedsReview, resolveNeedsReview } from '@/lib/needs-review/review';
import { WorkspaceSuspendedError } from '@/lib/billing/suspension';
import { BotRepliesPausedError } from '@/lib/whatsapp/bot-pause-error';
import { MetaApiError } from '@/lib/whatsapp/meta-api';
import { listCoupons } from './coupons';
import { saveBrowseSettings, saveCartSeries } from './marketing-settings';
import { handleOrderFollowupJob } from './order-followup';
import { requestChatDelete, runChatDelete } from '@/lib/inbox/chat-delete-job';
import { getWinbackSettings, handleWinbackJob, resetWinbackScheduleForTests, runWinbackScan, saveWinbackSettings, scheduleWinbackScans,
  winbackIntentKey } from './winback';
import { WINBACK_LIMITS, type WinbackInput } from './winback-config';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;
process.env.APP_URL ??= 'https://app.example.test';
process.env.ENCRYPTION_KEY ??= 'a'.repeat(64);
const ORIGIN = new URL(process.env.APP_URL).origin;

const DAY = 86_400_000;
const account = randomUUID(), other = randomUUID(), owner = randomUUID(), admin = randomUUID(), agent = randomUUID(), number = randomUUID();
const handle = `wb-${account.slice(0, 8)}`;
const asAdmin: TenantContext & { userId: string } = { accountId: account, userId: admin, role: 'admin' };
const asAgent: TenantContext & { userId: string } = { accountId: account, userId: agent, role: 'agent' };
const INPUT: WinbackInput = { enabled: true, after_days: 60, template: { name: 'wb_plain', language: 'en' }, coupon: null, external_reorder_after_days: null };
const WITH_CODE: WinbackInput = { ...INPUT, template: { name: 'wb_code', language: 'en' }, coupon: { percent_bps: 1500, hours: 72 } };
let db: pg.Client;
let phone = 0;

const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await db.query(sql, values)).rows as T[];
const app = <T,>(ctx: TenantContext, fn: (tx: TenantTransaction) => Promise<T>) => withTenant(ctx, fn, getPrisma());

async function person({ optedIn = true, chat = true, accountId = account } = {}): Promise<string> {
  const id = randomUUID();
  await q(`INSERT INTO contacts(id,account_id,user_id,name,phone,opted_in_at) VALUES($1,$2,$3,'Asha',$4,CASE WHEN $5 THEN now() END)`,
    [id, accountId, owner, `+14158${String(++phone).padStart(6, '0')}`, optedIn]);
  if (chat && accountId === account)
    await q('INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id) VALUES($1,$2,$3,$4)', [account, owner, id, number]);
  return id;
}
interface Over { status?: string; paid?: boolean; source?: string; optIn?: boolean | null; accountId?: string }
async function order(contactId: string, days: number, { status = 'fulfilled', paid = true, source = 'storefront', optIn = null, accountId = account }: Over = {}) {
  const id = randomUUID(), at = new Date(Date.now() - days * DAY - 60_000);
  await q(`INSERT INTO orders(id,account_id,source,external_id,contact_id,currency,subtotal_minor,shipping_minor,tax_minor,tax_inclusive,total_minor,status,
      priced_at,paid_at,amount_paid_minor,marketing_opt_in,created_at)
    VALUES($1::uuid,$2,$3,$1::text,$4,'INR',1000,0,0,true,1000,$5,$6,$7,$8,$9,$6)`,
    [id, accountId, source, contactId, status, at, paid ? at : null, paid ? 1000 : 0, optIn]);
  return id;
}
/** The row the nightly v1.4-i job keeps. */
const stat = (contactId: string, days: number, accountId = account) => q(`INSERT INTO contact_purchase_stats(account_id,contact_id,currency,orders_count,net_minor,
    first_order_at,last_order_at,recency_score,frequency_score,monetary_score,segment)
  VALUES($1,$2,'INR',1,1000,$3,$3,1,1,1,'lost')`, [accountId, contactId, new Date(Date.now() - days * DAY - 60_000)]);
/** A buyer whose last paid order is `days` old. */
async function buyer(days = 61, options: Parameters<typeof person>[0] & Over = {}) {
  const contactId = await person(options);
  const orderId = await order(contactId, days, options);
  await stat(contactId, days, options.accountId);
  return { contactId, orderId };
}
const queued = async (accountId = account) => (await q<{ id: string }>(
  "SELECT payload->>'orderId' AS id FROM jobs WHERE tenant_id=$1 AND type='commerce.winback' ORDER BY created_at", [accountId])).map((r) => r.id);
const run = (orderId: string, now?: Date) => handleWinbackJob(account, { orderId }, now);
const rowOf = async (orderId: string) => (await q<{ status: string; reason: string | null; contact_id: string; coupon_code: string | null }>(
  "SELECT status, reason, contact_id, coupon_code FROM contact_nudges WHERE kind='winback' AND subject_key=$1", [orderId]))[0];
const nudge = (contactId: string, status: string, days: number, key: string = randomUUID()) => q(`INSERT INTO contact_nudges(account_id,contact_id,kind,subject_key,
    status,created_at,settled_at) VALUES($1,$2,'winback',$3,$4,$5,CASE WHEN $4<>'pending' THEN $5::timestamptz END)`,
  [account, contactId, key, status, new Date(Date.now() - days * DAY)]);
const intentOf = async (orderId: string) => (await q<{ id: string }>('SELECT id FROM outbound_intents WHERE idempotency_key=$1',
  [`${account}:${winbackIntentKey(orderId)}`]))[0]?.id;
const consentEvent = (contactId: string, consent: boolean, minutes: number) => q(`INSERT INTO commerce_events(account_id,source,event,dedupe_key,contact_id,marketing_consent,created_at,payload)
  SELECT $1,'shopify','order_created',$2,$3,$4,at,jsonb_build_object('order_created_at',at) FROM (SELECT now() - make_interval(mins => $5) AS at) t`, [account, randomUUID(), contactId, consent, minutes]);
const sent = () => sends.text.mock.calls.length + sends.template.mock.calls.length;

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('win-back messages on PostgreSQL (v1.4-j)', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await q<{ name: string }>('SELECT current_database() AS name'))[0].name)) throw new Error('Requires an isolated test database');
    const role = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (role[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Winback', 'test-only-hash' FROM unnest($1::uuid[]) x",
      [[owner, admin, agent]]);
    for (const [id, shop] of [[account, handle], [other, `wb-${other.slice(0, 8)}`]]) {
      await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Winback',$2)", [id, owner]);
      await q("INSERT INTO account_subscriptions(account_id,plan_id) VALUES($1,'basic')", [id]);
      await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner')", [id, owner]);
      await q("INSERT INTO commerce_settings(account_id,currency,default_tax_rate_bps,checkout_enabled) VALUES($1,'INR',1800,true)", [id]);
      await q("INSERT INTO shop_storefronts(account_id,handle,published,template) VALUES($1,$2,true,'wellness')", [id, shop]);
    }
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'admin'),($1,$3,'agent')", [account, admin, agent]);
    await q(`INSERT INTO whatsapp_config(id,account_id,user_id,phone_number_id,access_token,status,is_default)
      VALUES($1,$2,$3,$4,'test-token','connected',true)`, [number, account, owner, `pn-${account}`]);
    for (const [ac, name, category, body] of [[account, 'wb_plain', 'Marketing', 'Hi {{1}}, we miss you: {{2}}'], [account, 'wb_name', 'Marketing', 'Hi {{1}}'],
      [account, 'wb_code', 'Marketing', 'Hi {{1}} {{2}} code {{3}} for {{4}} hours'], [account, 'wb_five', 'Marketing', '{{1}} {{2}} {{3}} {{4}} {{5}}'],
      [account, 'wb_utility', 'Utility', 'Hi {{1}}'], [other, 'wb_theirs', 'Marketing', 'Hi']])
      await q(`INSERT INTO message_templates(account_id,user_id,name,language,category,status,body_text) VALUES($1,$2,$3,'en',$4,'APPROVED',$5)`,
        [ac, owner, name, category, body]);
  });

  beforeEach(async () => {
    vi.stubEnv('WINBACK_REMINDERS_ENABLED', 'true');
    vi.stubEnv('RFM_SEGMENTS_ENABLED', 'true');
    sends.text.mockReset().mockResolvedValue({ whatsapp_message_id: 'wamid.text' });
    sends.template.mockReset().mockResolvedValue({ whatsapp_message_id: 'wamid.template' });
    sends.auditUser.mockReset().mockResolvedValue(owner);
    sends.beforeChat.mockReset();
    // Each test sees only its own buyers.
    await q('DELETE FROM contact_purchase_stats WHERE account_id=ANY($1::uuid[])', [[account, other]]);
    await q("DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])", [[account, other]]);
    await saveWinbackSettings(asAdmin, INPUT);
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

  describe('the daily scan', () => {
    it('queues a buyer who just passed the wait once, and never the old ones', async () => {
      const due = await buyer(60), late = await buyer(66);
      await buyer(59);
      await buyer(67);
      await buyer(300);
      expect(await runWinbackScan(account)).toBe(2);
      expect((await queued()).sort()).toEqual([due.orderId, late.orderId].sort());
      expect(await runWinbackScan(account)).toBe(0);
      expect(await runWinbackScan(account, new Date(Date.now() + DAY / 2))).toBe(0);
      expect(await rowOf(due.orderId)).toBeUndefined();
    });

    it('leaves out a buyer who ordered again, is blocked, opted out or archived, or had a win-back', async () => {
      const again = await buyer(), cancelled = await buyer(), blocked = await buyer(), out = await buyer(), done = await buyer(), recent = await buyer(), old = await buyer(), away = await buyer();
      await q('UPDATE contacts SET archived_at=now() WHERE id=$1', [away.contactId]);
      await order(again.contactId, 2, { status: 'new', paid: false });
      await order(cancelled.contactId, 2, { status: 'cancelled', paid: false });
      await q('UPDATE contacts SET blocked_at=now() WHERE id=$1', [blocked.contactId]);
      await q('UPDATE contacts SET opted_out_at=now() WHERE id=$1', [out.contactId]);
      await nudge(done.contactId, 'skipped', 1, done.orderId);
      await nudge(recent.contactId, 'sent', 89);
      await nudge(old.contactId, 'sent', 91);
      expect(await runWinbackScan(account)).toBe(2);
      expect((await queued()).sort()).toEqual([cancelled.orderId, old.orderId].sort());
    });

    it('queues and records nothing while it cannot send, so the buyer is still found later', async () => {
      const { orderId } = await buyer();
      await q("UPDATE message_templates SET status='PAUSED' WHERE account_id=$1 AND name='wb_plain'", [account]);
      expect(await runWinbackScan(account)).toBe(0);
      await q("UPDATE message_templates SET status='APPROVED' WHERE account_id=$1 AND name='wb_plain'", [account]);
      await q("UPDATE account_subscriptions SET status='suspended', suspended_at=now() WHERE account_id=$1", [account]);
      expect(await runWinbackScan(account)).toBe(0);
      await q("UPDATE account_subscriptions SET status='active', suspended_at=NULL WHERE account_id=$1", [account]);
      vi.stubEnv('RFM_SEGMENTS_ENABLED', '');
      expect(await runWinbackScan(account)).toBe(0);
      vi.stubEnv('RFM_SEGMENTS_ENABLED', 'true');
      await q('UPDATE shop_storefronts SET published=false WHERE account_id=$1', [account]);
      expect(await runWinbackScan(account)).toBe(0);
      await q('UPDATE shop_storefronts SET published=true WHERE account_id=$1', [account]);
      await saveWinbackSettings(asAdmin, WITH_CODE);
      await q('UPDATE commerce_settings SET checkout_enabled=false WHERE account_id=$1', [account]);
      expect(await runWinbackScan(account)).toBe(0);
      await q('UPDATE commerce_settings SET checkout_enabled=true WHERE account_id=$1', [account]);
      await q("UPDATE whatsapp_config SET status='disconnected', access_token='', is_default=false WHERE id=$1", [number]);
      expect(await runWinbackScan(account)).toBe(0);
      await q("UPDATE whatsapp_config SET status='connected', access_token='test-token', is_default=true WHERE id=$1", [number]);
      expect([await rowOf(orderId), await queued()]).toEqual([undefined, []]);
      expect(await runWinbackScan(account)).toBe(1);
    });

    it('queues 500 a day and the rest the next day', async () => {
      await q(`WITH c AS (INSERT INTO contacts(account_id,user_id,name,phone,opted_in_at)
          SELECT $1,$2,'Bulk','+1416' || lpad(n::text,7,'0'),now() FROM generate_series(1,503) n RETURNING id),
        o AS (INSERT INTO orders(account_id,source,contact_id,currency,subtotal_minor,total_minor,tax_inclusive,status,priced_at,paid_at,amount_paid_minor,created_at)
          SELECT $1,'storefront',id,'INR',1000,1000,true,'fulfilled',$3,$3,1000,$3 FROM c RETURNING contact_id)
        INSERT INTO contact_purchase_stats(account_id,contact_id,currency,orders_count,net_minor,first_order_at,last_order_at,recency_score,frequency_score,monetary_score,segment)
          SELECT $1,contact_id,'INR',1,1000,$3,$3,1,1,1,'lost' FROM o`, [account, owner, new Date(Date.now() - 61 * DAY)]);
      expect(await runWinbackScan(account)).toBe(WINBACK_LIMITS.perDay);
      expect(await runWinbackScan(account, new Date(Date.now() + DAY))).toBe(3);
    });

    it('is scheduled once per local day, only for workspaces that turned it on', async () => {
      resetWinbackScheduleForTests();
      await q(`INSERT INTO workspace_inbox_settings(account_id,timezone) VALUES($1,'Asia/Kolkata') ON CONFLICT (account_id) DO UPDATE SET timezone=EXCLUDED.timezone`, [account]);
      const at = (iso: string) => scheduleWinbackScans(Date.parse(iso), true);
      const mine = () => q<{ tenant_id: string; dedupe_key: string }>("SELECT tenant_id, dedupe_key FROM jobs WHERE type='commerce.winback_scan' AND tenant_id=ANY($1::uuid[])", [[account, other]]);
      await at('2026-11-02T04:00:00Z');
      expect(await mine()).toEqual([]);
      await at('2026-11-02T06:00:00Z');
      await at('2026-11-02T09:00:00Z');
      expect(await mine()).toEqual([{ tenant_id: account, dedupe_key: `winback-scan:${account}:2026-11-02` }]);
    });
  });

  describe('the message', () => {
    it('sends the template once with the name and the shop link', async () => {
      const { orderId, contactId } = await buyer();
      expect(await run(orderId)).toBe('sent');
      expect(await run(orderId)).toBeNull();
      expect(sends.template).toHaveBeenCalledTimes(1);
      expect(sends.template.mock.calls[0][0]).toMatchObject({ contactId, templateName: 'wb_plain', params: ['Asha', `${ORIGIN}/s/${handle}`] });
      expect(sends.text).not.toHaveBeenCalled();
      expect(await rowOf(orderId)).toEqual({ status: 'sent', reason: null, contact_id: contactId, coupon_code: null });
    });

    it('stops when the buyer ordered again, the last order was cancelled, or an agent has the chat', async () => {
      const again = await buyer(), cancelled = await buyer(), held = await buyer();
      await order(again.contactId, 0, { status: 'new', paid: false });
      await q("UPDATE orders SET status='cancelled' WHERE id=$1", [cancelled.orderId]);
      await q('UPDATE conversations SET bot_paused=true WHERE contact_id=$1', [held.contactId]);
      expect([await run(again.orderId), await run(cancelled.orderId), await run(held.orderId)]).toEqual(['order_placed', 'order_cancelled', 'bot_paused']);
      expect(await rowOf(again.orderId)).toMatchObject({ status: 'skipped', reason: 'order_placed' });
      expect(sent()).toBe(0);
    });

    it('writes nothing into a chat that waits to be deleted, so it does go', async () => {
      const { orderId, contactId } = await buyer();
      const [{ id: chat }] = await q<{ id: string }>('SELECT id::text AS id FROM conversations WHERE contact_id=$1', [contactId]);
      expect(await requestChatDelete({ accountId: account, userId: owner, role: 'owner' }, chat, 'delete')).toBe(true);
      expect(await run(orderId)).toBe('no_conversation');
      expect(await rowOf(orderId)).toMatchObject({ status: 'skipped', reason: 'no_conversation' });
      expect(await intentOf(orderId)).toBeUndefined();
      expect(sent()).toBe(0);
      const [job] = await q<{ id: string; payload: Record<string, unknown> }>("SELECT id::text AS id, payload FROM jobs WHERE type='inbox.chat_delete' AND payload->>'conversationId'=$1", [chat]);
      expect(await runChatDelete(account, job.payload, job.id)).toBe('deleted');
    });

    it('sends at most one per contact in 90 days, also when two jobs run at the same time', async () => {
      const capped = await buyer(), free = await buyer();
      await nudge(capped.contactId, 'sent', 89);
      await nudge(free.contactId, 'sent', 91);
      expect([await run(capped.orderId), await run(free.orderId)]).toEqual(['cooldown', 'sent']);
      const twin = await buyer(62);
      const older = await order(twin.contactId, 63);
      sends.template.mockClear();
      expect((await Promise.all([run(twin.orderId), run(older)])).sort()).toEqual(['cooldown', 'sent']);
      expect(sends.template).toHaveBeenCalledTimes(1);
    });

    it('accepts any one explicit yes, and a newer no, a block or an opt-out refuses', async () => {
      const byOrder = await buyer(61, { optedIn: false, optIn: true });
      const byStore = await buyer(61, { optedIn: false });
      await consentEvent(byStore.contactId, true, 5);
      expect([await run(byOrder.orderId), await run(byStore.orderId)]).toEqual(['sent', 'sent']);

      const none = await buyer(61, { optedIn: false });
      const orderNo = await buyer(61, { optedIn: false, optIn: false });
      await order(orderNo.contactId, 90, { optIn: true });
      const storeNo = await buyer(61, { optedIn: false });
      await consentEvent(storeNo.contactId, true, 60);
      await consentEvent(storeNo.contactId, false, 5);
      for (const b of [none, orderNo, storeNo]) expect(await run(b.orderId)).toBe('no_marketing_consent');

      const blocked = await buyer(61, { optIn: true }), out = await buyer(61, { optIn: true });
      for (const b of [blocked, out]) await consentEvent(b.contactId, true, 5);
      await q('UPDATE contacts SET blocked_at=now() WHERE id=$1', [blocked.contactId]);
      await q('UPDATE contacts SET opted_out_at=now() WHERE id=$1', [out.contactId]);
      expect([await run(blocked.orderId), await run(out.orderId)]).toEqual(['contact_blocked', 'opted_out']);
      // A07: archived after the scan queued them.
      const away = await buyer(61, { optIn: true });
      await q('UPDATE contacts SET archived_at=now() WHERE id=$1', [away.contactId]);
      expect(await run(away.orderId)).toBe('contact_archived');
      expect(sent()).toBe(2);
    });

    it('the newest answer of all three places decides, and a no at the same moment wins', async () => {
      const optedIn = (b: { contactId: string }, days: number) => q('UPDATE contacts SET opted_in_at=$2 WHERE id=$1', [b.contactId, new Date(Date.now() - days * DAY)]);
      const orderNo = await buyer(61, { optIn: false }), storeNo = await buyer(61, { optIn: true }), same = await buyer(61, { optIn: false });
      await optedIn(orderNo, 100);
      await optedIn(storeNo, 100);
      await consentEvent(storeNo.contactId, false, 5);
      await q('UPDATE contacts SET opted_in_at=(SELECT created_at FROM orders WHERE id=$2) WHERE id=$1', [same.contactId, same.orderId]);
      for (const b of [orderNo, storeNo, same]) expect(await run(b.orderId)).toBe('no_marketing_consent');

      const yesAgain = await buyer(61, { optIn: false }), storeYes = await buyer(61, { optedIn: false, optIn: false });
      await consentEvent(yesAgain.contactId, false, 60 * 24 * 10);
      await optedIn(yesAgain, 1);
      await consentEvent(storeYes.contactId, true, 5);
      expect([await run(yesAgain.orderId), await run(storeYes.orderId)]).toEqual(['sent', 'sent']);

      // An old yes order of the store ships only now: it does not beat the no given after it.
      const shippedLate = await buyer(61, { optedIn: false, optIn: false });
      await q(`INSERT INTO commerce_events(account_id,source,event,external_id,dedupe_key,contact_id,marketing_consent,payload)
        VALUES($1,'shopify','order_fulfilled','1',$2,$3,true,$4)`, [account, randomUUID(), shippedLate.contactId,
        { order_created_at: new Date(Date.now() - 90 * DAY).toISOString() }]);
      expect(await run(shippedLate.orderId)).toBe('no_marketing_consent');
      expect(sent()).toBe(2);
    });

    describe('and the reorder reminder', () => {
      const reorder = (orderId: string) => handleOrderFollowupJob(account, { orderId, kind: 'repeat_purchase' }, { attempts: 1, maxAttempts: 5 });
      const ledger = async (orderId: string) => (await q("SELECT status, reason FROM order_messages WHERE order_id=$1 AND kind='repeat_purchase'", [orderId]))[0];
      const cooldown = { status: 'skipped', reason: 'cooldown' }, sentOne = { status: 'sent', reason: null };
      beforeAll(() => q("INSERT INTO order_notice_templates(account_id,kind,template_name,language) VALUES($1,'repeat_purchase','wb_name','en')", [account]));
      afterAll(() => q("DELETE FROM order_notice_templates WHERE account_id=$1 AND kind='repeat_purchase'", [account]));

      it('never go to one buyer on the same day, whichever is first', async () => {
        const first = await buyer(61, { optIn: true }), second = await buyer(61, { optIn: true });
        expect([await run(first.orderId), await reorder(first.orderId)]).toEqual(['sent', cooldown]);
        expect([await reorder(second.orderId), await run(second.orderId)]).toEqual([sentOne, 'cooldown']);
        expect(await ledger(first.orderId)).toEqual(cooldown);
        expect(await rowOf(second.orderId)).toMatchObject(cooldown);
        expect(sends.template).toHaveBeenCalledTimes(2);
      });

      it('both go out when they are more than a day apart', async () => {
        const a = await buyer(61, { optIn: true }), b = await buyer(61, { optIn: true });
        await run(a.orderId);
        await q("UPDATE contact_nudges SET created_at=now()-interval '25 hours', settled_at=now()-interval '25 hours' WHERE subject_key=$1", [a.orderId]);
        expect(await reorder(a.orderId)).toEqual(sentOne);
        await q("INSERT INTO order_messages(account_id,order_id,kind,status,updated_at) VALUES($1,$2,'repeat_purchase','sent',now()-interval '25 hours')", [account, b.orderId]);
        expect(await run(b.orderId)).toBe('sent');
      });

      it('see each other while one is being sent, and when both start at once', async () => {
        const a = await buyer(61, { optIn: true }), b = await buyer(61, { optIn: true });
        let during: unknown;
        sends.template.mockImplementationOnce(async () => { during = await run(a.orderId); return { whatsapp_message_id: 'wamid.1' }; });
        expect([await reorder(a.orderId), during]).toEqual([sentOne, 'cooldown']);
        sends.template.mockImplementationOnce(async () => { during = await reorder(b.orderId); return { whatsapp_message_id: 'wamid.2' }; });
        expect([await run(b.orderId), during]).toEqual(['sent', cooldown]);
        for (let i = 0; i < 3; i++) {
          const c = await buyer(61, { optIn: true });
          sends.template.mockClear();
          await Promise.all([run(c.orderId), reorder(c.orderId)]);
          expect(sends.template).toHaveBeenCalledTimes(1);
        }
      });

      it('checks once more just before the send', async () => {
        const { orderId } = await buyer(61, { chat: false, source: 'shopify' });
        sends.beforeChat.mockImplementationOnce(() => q("INSERT INTO order_messages(account_id,order_id,kind,status) VALUES($1,$2,'repeat_purchase','sent')", [account, orderId]));
        expect(await run(orderId)).toBe('cooldown');
        expect(await rowOf(orderId)).toMatchObject(cooldown);
        expect(sent()).toBe(0);
      });

      it('leaves the Bodhinox reorder reminder alone while the switch is off', async () => {
        const { orderId } = await buyer(61, { optIn: true });
        await run(orderId);
        vi.stubEnv('WINBACK_REMINDERS_ENABLED', '');
        let during: unknown;
        sends.template.mockImplementationOnce(async () => { during = await ledger(orderId); return { whatsapp_message_id: 'wamid.3' }; });
        expect(await reorder(orderId)).toEqual(sentOne);
        expect(during).toBeUndefined();
      });
    });

    it('never goes on the day of a recommended product, also with its own switch off for the reorder reminder (backlog 357)', async () => {
      const picked = (contactId: string, hours = 1) => q(`INSERT INTO contact_nudges(account_id,contact_id,kind,subject_key,status,created_at,settled_at)
        VALUES($1,$2,'product_pick',$3,'sent',now()-make_interval(hours => $4),now()-make_interval(hours => $4))`, [account, contactId, `${contactId}:20270101`, hours]);
      const today = await buyer(), before = await buyer(), late = await buyer(61, { chat: false, source: 'shopify' });
      await picked(today.contactId);
      await picked(before.contactId, 25);
      sends.beforeChat.mockImplementationOnce(() => picked(late.contactId));
      expect([await run(today.orderId), await run(before.orderId), await run(late.orderId)]).toEqual(['cooldown', 'sent', 'cooldown']);
      await q("INSERT INTO order_notice_templates(account_id,kind,template_name,language) VALUES($1,'repeat_purchase','wb_name','en')", [account]);
      const reorder = (orderId: string) => handleOrderFollowupJob(account, { orderId, kind: 'repeat_purchase' }, { attempts: 1, maxAttempts: 5 });
      const again = await buyer(61, { optIn: true });
      await picked(again.contactId);
      vi.stubEnv('WINBACK_REMINDERS_ENABLED', '');
      vi.stubEnv('PRODUCT_PICKS_ENABLED', 'true');
      expect(await reorder(again.orderId)).toEqual({ status: 'skipped', reason: 'cooldown' });
      await q("DELETE FROM order_notice_templates WHERE account_id=$1 AND kind='repeat_purchase'", [account]);
    });

    it('opens a chat for a store buyer who has none', async () => {
      const { orderId, contactId } = await buyer(61, { chat: false, source: 'shopify' });
      expect(await run(orderId)).toBe('sent');
      const chats = await q<{ id: string; whatsapp_config_id: string }>('SELECT id, whatsapp_config_id FROM conversations WHERE contact_id=$1', [contactId]);
      expect(chats).toEqual([{ id: sends.template.mock.calls[0][0].conversationId, whatsapp_config_id: number }]);
      const unreachable = await buyer(61, { chat: false, source: 'shopify' });
      await q("UPDATE contacts SET phone='' WHERE id=$1", [unreachable.contactId]);
      expect(await run(unreachable.orderId)).toBe('no_address');
    });

    it('messages a contact merged after queueing once, as the kept contact', async () => {
      const merged = await buyer(), kept = await person({ chat: false });
      await q("UPDATE contacts SET phone='' WHERE id=$1", [kept]);
      await mergeContacts({ ...asAdmin, role: 'admin' }, kept, merged.contactId);
      expect(await run(merged.orderId)).toBe('sent');
      expect(await rowOf(merged.orderId)).toMatchObject({ status: 'sent', contact_id: kept });
      expect(await run(merged.orderId)).toBeNull();
      expect(sends.template).toHaveBeenCalledTimes(1);
      expect(sends.template.mock.calls[0][0]).toMatchObject({ contactId: kept });
    });
  });

  describe('unclear and refused sends', () => {
    it('lists an unclear send for review, never repeats it, and sends once more on "Send again"', async () => {
      const { orderId, contactId } = await buyer();
      sends.template.mockRejectedValueOnce(new Error('socket hang up'));
      expect([await run(orderId), await run(orderId)]).toEqual(['uncertain', null]);
      expect(sends.template).toHaveBeenCalledTimes(1);
      expect(await rowOf(orderId)).toMatchObject({ status: 'outcome_unknown', reason: 'uncertain' });
      const id = await intentOf(orderId);
      expect((await listNeedsReview(asAdmin)).items.find((item) => item.id === id)).toMatchObject({ kind: 'order', contact: { id: contactId } });
      await resolveNeedsReview(asAdmin, id, 'send_again');
      expect([await run(orderId), await run(orderId)]).toEqual(['sent', null]);
      expect(sends.template).toHaveBeenCalledTimes(2);
      expect(await rowOf(orderId)).toMatchObject({ status: 'sent', reason: null });
    });

    it('records a message our own checks stopped as not sent, but keeps an earlier unclear one after "Send again"', async () => {
      for (const [reason, error] of [['bot_paused', new BotRepliesPausedError()], ['workspace_suspended', new WorkspaceSuspendedError('admin')]] as const) {
        const { orderId } = await buyer();
        sends.template.mockReset().mockRejectedValueOnce(error);
        expect([await run(orderId), await run(orderId)]).toEqual([reason, null]);
        expect(await rowOf(orderId)).toMatchObject({ status: 'skipped', reason });
        expect(sends.template).toHaveBeenCalledTimes(1);
      }
      const { orderId } = await buyer();
      sends.template.mockReset().mockRejectedValueOnce(new Error('socket hang up')).mockRejectedValueOnce(new BotRepliesPausedError());
      expect(await run(orderId)).toBe('uncertain');
      await resolveNeedsReview(asAdmin, await intentOf(orderId), 'send_again');
      expect([await run(orderId), await run(orderId)]).toEqual(['uncertain', null]);
      // It may have arrived, so it counts for the 90 days.
      expect(await rowOf(orderId)).toMatchObject({ status: 'outcome_unknown', reason: 'uncertain' });
      expect(sends.template).toHaveBeenCalledTimes(2);
    });

    it('after "Send again" a message stopped while planned, or refused by Meta, stays unclear and counts for the 90 days', async () => {
      for (const refused of [false, true]) {
        const { orderId, contactId } = await buyer(62);
        const older = await order(contactId, 63);
        sends.template.mockReset().mockRejectedValueOnce(new Error('socket hang up')).mockRejectedValueOnce(new MetaApiError('Refused', { httpStatus: 400, code: 131000 }));
        expect(await run(orderId)).toBe('uncertain');
        await resolveNeedsReview(asAdmin, await intentOf(orderId), 'send_again');
        const paused = (on: boolean) => q('UPDATE conversations SET bot_paused=$2 WHERE contact_id=$1', [contactId, on]);
        if (!refused) await paused(true);
        expect(await run(orderId)).toBe('uncertain');
        expect(await rowOf(orderId)).toMatchObject({ status: 'outcome_unknown', reason: 'uncertain' });
        await paused(false);
        expect(await run(older)).toBe('cooldown');
        expect(sends.template).toHaveBeenCalledTimes(refused ? 2 : 1);
      }
    });

    it('sends nothing more after "It was sent"', async () => {
      const { orderId } = await buyer();
      sends.template.mockRejectedValueOnce(new Error('socket hang up'));
      await run(orderId);
      const counts = async () => {
        const view = await getWinbackSettings(asAgent);
        const of = (status: string) => (view.available && view.stats.find((s) => s.status === status)?.count) || 0;
        return { sent: of('sent'), unclear: of('outcome_unknown') };
      };
      const before = await counts();
      await resolveNeedsReview(asAdmin, await intentOf(orderId), 'was_sent');
      // The job is done and does not run again: the card counts it as sent all the same.
      expect(await counts()).toEqual({ sent: before.sent + 1, unclear: before.unclear - 1 });
      await run(orderId);
      expect(sends.template).toHaveBeenCalledTimes(1);
    });

    it('records a refusal by WhatsApp as failed and does not retry it', async () => {
      const { orderId } = await buyer();
      sends.template.mockRejectedValueOnce(new MetaApiError('Refused', { code: 131049, httpStatus: 400 }));
      expect([await run(orderId), await run(orderId)]).toEqual(['provider_rejected', null]);
      expect(await rowOf(orderId)).toMatchObject({ status: 'failed', reason: 'provider_rejected' });
      expect(sends.template).toHaveBeenCalledTimes(1);
    });

    it('after a crash: an accepted send is only recorded, a claim without a send goes out once', async () => {
      const gone = await buyer(), claimed = await buyer();
      expect(await run(gone.orderId)).toBe('sent');
      await q("UPDATE contact_nudges SET status='pending', settled_at=NULL WHERE subject_key=$1", [gone.orderId]);
      expect(await run(gone.orderId)).toBe('sent');
      expect(sends.template).toHaveBeenCalledTimes(1);
      expect(await rowOf(gone.orderId)).toMatchObject({ status: 'sent' });
      await nudge(claimed.contactId, 'pending', 0, claimed.orderId);
      expect([await run(claimed.orderId), await run(claimed.orderId)]).toEqual(['sent', null]);
      expect(sends.template).toHaveBeenCalledTimes(2);
    });
  });

  describe('the code', () => {
    it('makes one single-use code, reuses it on a retry, and shows it nowhere else', async () => {
      const logs = [vi.spyOn(console, 'log'), vi.spyOn(console, 'warn'), vi.spyOn(console, 'error')];
      await saveWinbackSettings(asAdmin, WITH_CODE);
      const { orderId } = await buyer();
      sends.auditUser.mockRejectedValueOnce(new Error('database gone')); // before the send: the job retries
      await expect(run(orderId)).rejects.toThrow();
      const { coupon_code: code, status } = await rowOf(orderId);
      expect([status, typeof code]).toEqual(['pending', 'string']);
      expect(await run(orderId)).toBe('sent');
      const params = sends.template.mock.calls[0][0].params as string[];
      expect(params.slice(2)[0]).toBe(code);
      expect(Number(params[3])).toBeGreaterThanOrEqual(71);
      expect((await rowOf(orderId)).coupon_code).toBe(code);
      const coupons = await q<Record<string, unknown>>("SELECT * FROM coupons WHERE account_id=$1 AND auto_source='winback'", [account]);
      expect(coupons).toHaveLength(1);
      expect(coupons[0]).toMatchObject({ code, kind: 'percent', value: expect.anything(), max_redemptions: 1, ends_at: expect.any(Date) });
      expect(JSON.stringify(await listCoupons(asAdmin))).not.toContain(code);
      expect(JSON.stringify(logs.flatMap((l) => l.mock.calls))).not.toContain(code);
      expect(JSON.stringify(await q('SELECT * FROM audit_logs WHERE account_id=$1', [account]))).not.toContain(code);
      logs.forEach((l) => l.mockRestore());
    });

    it('makes a new code on "Send again" when the old one has under a day left, else keeps it', async () => {
      await saveWinbackSettings(asAdmin, WITH_CODE);
      for (const [hoursLater, kept] of [[71, false], [10, true]] as const) {
        const { orderId } = await buyer();
        sends.template.mockRejectedValueOnce(new Error('socket hang up'));
        expect(await run(orderId)).toBe('uncertain');
        const { coupon_code: first } = await rowOf(orderId);
        await resolveNeedsReview(asAdmin, await intentOf(orderId), 'send_again');
        expect(await run(orderId, new Date(Date.now() + hoursLater * 3_600_000))).toBe('sent');
        const { coupon_code: second } = await rowOf(orderId);
        const params = sends.template.mock.lastCall![0].params as string[];
        expect([params[2], second === first]).toEqual([second, kept]);
        expect(Number(params[3])).toBeGreaterThanOrEqual(24);
      }
    });

    it('skips a store buyer, a closed shop and an edited template without making a code', async () => {
      const codes = () => q('SELECT code FROM coupons WHERE account_id=$1', [account]);
      await saveWinbackSettings(asAdmin, WITH_CODE);
      const before = await codes();
      const store = await buyer(61, { source: 'woocommerce' }), closed = await buyer(), noCheckout = await buyer(), edited = await buyer();
      expect(await run(store.orderId)).toBe('coupon_not_for_store');
      await q('UPDATE shop_storefronts SET published=false WHERE account_id=$1', [account]);
      expect(await run(closed.orderId)).toBe('no_shop_link');
      await q('UPDATE shop_storefronts SET published=true WHERE account_id=$1', [account]);
      await q('UPDATE commerce_settings SET checkout_enabled=false WHERE account_id=$1', [account]);
      expect(await run(noCheckout.orderId)).toBe('checkout_off');
      await q('UPDATE commerce_settings SET checkout_enabled=true WHERE account_id=$1', [account]);
      await saveWinbackSettings(asAdmin, INPUT);
      await q("UPDATE message_templates SET body_text='Hi {{1}} {{3}}' WHERE account_id=$1 AND name='wb_plain'", [account]);
      expect(await run(edited.orderId)).toBe('template_refused');
      await q("UPDATE message_templates SET body_text='Hi {{1}}, we miss you: {{2}}' WHERE account_id=$1 AND name='wb_plain'", [account]);
      expect(await codes()).toEqual(before);
      expect(sent()).toBe(0);
    });
  });

  describe('settings and tenancy', () => {
    it('lets an admin save, an agent only read, and refuses a template it cannot use', async () => {
      const saved = await saveWinbackSettings(asAdmin, { ...WITH_CODE, external_reorder_after_days: 30 });
      expect(saved).toMatchObject({ available: true, ...WITH_CODE, external_reorder_after_days: 30, template_usable: true });
      expect(await getWinbackSettings(asAgent)).toEqual(saved);
      await expect(saveWinbackSettings(asAgent, INPUT)).rejects.toThrow();
      const refused = async (patch: Partial<WinbackInput>) => {
        const error = await saveWinbackSettings(asAdmin, { ...INPUT, ...patch }).catch((e: unknown) => e);
        return JSON.stringify(error);
      };
      const named = (name: string) => ({ name, language: 'en' });
      for (const name of ['wb_theirs', 'wb_utility', 'nope']) expect(await refused({ template: named(name) })).toContain('"reason":"template"');
      expect(await refused({ template: named('wb_code') })).toContain('template_has_code');
      expect(await refused({ template: named('wb_five'), coupon: WITH_CODE.coupon })).toContain('template_has_code');
      expect(await refused({ coupon: WITH_CODE.coupon })).toContain('template_needs_code');
      await q('UPDATE shop_storefronts SET published=false WHERE account_id=$1', [account]);
      expect(await refused({})).toContain('needs_shop');
      await saveWinbackSettings(asAdmin, { ...INPUT, template: named('wb_name') });
      await q('UPDATE shop_storefronts SET published=true WHERE account_id=$1', [account]);
    });

    it('can always be turned off, whatever happened to the template, the shop or the checkout', async () => {
      await q(`INSERT INTO message_templates(account_id,user_id,name,language,category,status,body_text)
        VALUES($1,$2,'wb_gone','en','Marketing','APPROVED','Hi {{1}} {{2}} code {{3}}')`, [account, owner]);
      const on = { ...WITH_CODE, template: { name: 'wb_gone', language: 'en' } };
      await saveWinbackSettings(asAdmin, on);
      await q("DELETE FROM message_templates WHERE account_id=$1 AND name='wb_gone'", [account]);
      await q('UPDATE shop_storefronts SET published=false WHERE account_id=$1', [account]);
      try {
        await expect(saveWinbackSettings(asAdmin, on)).rejects.toThrow();
        await saveWinbackSettings(asAdmin, { ...on, enabled: false, external_reorder_after_days: 45 });
        expect(await q('SELECT winback_enabled, external_reorder_after_days FROM shop_marketing_settings WHERE account_id=$1', [account]))
          .toEqual([{ winback_enabled: false, external_reorder_after_days: 45 }]);
        await expect(saveWinbackSettings(asAdmin, on)).rejects.toThrow();
      } finally {
        await q('UPDATE shop_storefronts SET published=true WHERE account_id=$1', [account]);
      }
    });

    it('leaves the other marketing settings alone, and they leave it alone', async () => {
      const columns = async () => {
        const [row] = await q('SELECT to_jsonb(m) AS r FROM shop_marketing_settings m WHERE account_id=$1', [account]);
        const all = Object.entries(row.r as Record<string, unknown>).filter(([k]) => k !== 'updated_at');
        const ours = (k: string) => k.startsWith('winback_') || k === 'external_reorder_after_days';
        return { ours: all.filter(([k]) => ours(k)), theirs: all.filter(([k]) => !ours(k)) };
      };
      await saveBrowseSettings(asAdmin, { enabled: true, delay_minutes: 45, template: { name: 'wb_name', language: 'en' } });
      const before = await columns();
      await saveWinbackSettings(asAdmin, { ...WITH_CODE, after_days: 90 });
      const after = await columns();
      expect(after.theirs).toEqual(before.theirs);
      expect(after.ours).not.toEqual(before.ours);
      await saveBrowseSettings(asAdmin, { enabled: false, delay_minutes: 60, template: null });
      await saveCartSeries(asAdmin, null);
      expect((await columns()).ours).toEqual(after.ours);
    });

    it('never reads or changes another workspace', async () => {
      const mine = await buyer(), theirs = await buyer(61, { accountId: other });
      expect(await runWinbackScan(other)).toBe(0); // it has no settings of its own
      await q("INSERT INTO shop_marketing_settings(account_id,winback_enabled,winback_template_name,winback_language) VALUES($1,true,'wb_theirs','en')", [other]);
      await q(`INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,access_token,status,is_default)
        VALUES($1,$2,$3,'test-token','connected',true)`, [other, owner, `pn-${other}`]);
      expect(await handleWinbackJob(other, { orderId: mine.orderId })).toBeNull();
      expect(await run(theirs.orderId)).toBeNull();
      expect(await runWinbackScan(other)).toBe(1);
      expect([await queued(other), await queued()]).toEqual([[theirs.orderId], []]);
      expect([await rowOf(mine.orderId), await rowOf(theirs.orderId), sent()]).toEqual([undefined, undefined, 0]);
      await expect(app(asAdmin, (tx) => tx.$queryRaw`SELECT * FROM crm_winback_accounts()`)).rejects.toThrow(/permission denied/);
      const seen = await app(asAdmin, (tx) => tx.$queryRaw<{ id: string }[]>`SELECT account_id::text AS id FROM shop_marketing_settings`);
      expect(seen).toEqual([{ id: account }]);
    });

    it('does nothing with the switch off, also for jobs already queued', async () => {
      const { orderId } = await buyer();
      expect(await runWinbackScan(account)).toBe(1);
      vi.stubEnv('WINBACK_REMINDERS_ENABLED', '');
      expect([await scheduleWinbackScans(Date.now(), true), await runWinbackScan(account), await run(orderId), await getWinbackSettings(asAgent)])
        .toEqual([0, 0, null, { available: false }]);
      expect([await rowOf(orderId), sent()]).toEqual([undefined, 0]);
    });
  });

  it('keeps the worker from writing the settings', async () => {
    await expect(withTenant({ accountId: account, role: 'owner' }, (tx) =>
      tx.$executeRaw`UPDATE shop_marketing_settings SET winback_enabled=false WHERE account_id=${account}::uuid`, getWorkerPrisma())).rejects.toThrow();
  });
});
