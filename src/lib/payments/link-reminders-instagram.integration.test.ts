import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/** Runs once between the reminder's checks and its send. */
const h = vi.hoisted(() => ({ between: null as (() => Promise<unknown>) | null, fail: null as Error | null }));
vi.mock('@/lib/whatsapp/bot-pause', async (original) => {
  const real = await original<typeof import('@/lib/whatsapp/bot-pause')>();
  return { ...real, assertBotRepliesEnabled: async (accountId: string, conversationId: string) => {
    await real.assertBotRepliesEnabled(accountId, conversationId);
    const between = h.between;
    h.between = null;
    await between?.();
    const fail = h.fail;
    h.fail = null;
    if (fail) throw fail;
  } };
});

import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { requestChatDelete, runChatDelete } from '@/lib/inbox/chat-delete-job';
import { withJobScope } from '@/lib/jobs/scope';
import { listNeedsReview, resolveNeedsReview } from '@/lib/needs-review/review';
import { BotRepliesPausedError } from '@/lib/whatsapp/bot-pause-error';
import { encrypt } from '@/lib/whatsapp/encryption';
import { linkReminderIntentKey } from './link-reminder-queue';
import { handleLinkReminderJob, schedulePaymentReminders } from './link-reminders';
import { sendPaymentLinkMessage } from './links';
import { getPaymentNudges, savePaymentNudges } from './nudge-settings';
import { paymentCard, paymentCardPayload } from './payment-card';
import { savePaymentProvider } from './providers';

// Backlog 352 on PostgreSQL: reminders for unpaid payment links in Instagram chats. The network (Razorpay and Meta) is the only
// fake; links, reminders, intents, jobs, the send checks and RLS are real. WhatsApp: link-reminders.integration.test.ts.
const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;
process.env.ENCRYPTION_KEY ??= 'a'.repeat(64);

const ENV = {
  PAYMENT_REMINDERS_ENABLED: 'true', INSTAGRAM_PAYMENT_REMINDERS_ENABLED: 'true', SEND_GUARD_ENABLED: '', COD_TO_PREPAID_ENABLED: '',
  INSTAGRAM_ENABLED: 'true', INSTAGRAM_APP_ID: '123456', INSTAGRAM_APP_SECRET: 'test-only-secret', INSTAGRAM_WEBHOOK_VERIFY_TOKEN: 'test-only-verify',
  INSTAGRAM_HUMAN_AGENT_ENABLED: 'true', APP_URL: 'https://app.example.test',
};
const A = randomUUID(), B = randomUUID(), admin = randomUUID();
const asAdmin = { accountId: A, userId: admin, role: 'admin' as const };
const seed = String(Date.now()).slice(-9);
const meta = { jobId: randomUUID(), attempts: 1, maxAttempts: 5 };
const HOUR = 3_600_000;
// Tomorrow 22:00 in India, inside the default quiet hours, which end at 09:00.
const NIGHT = new Date(`${new Date(Date.now() + 86_400_000).toISOString().slice(0, 10)}T16:30:00.000Z`);
const OPEN = new Date(NIGHT.getTime() + 11 * HOUR);
let db: pg.Client;
let ig = '';
let n = 0;
/** What Razorpay says about each link and each order's payments (`refused`: the HTTP status), and what reached Instagram. */
const gateway = new Map<string, Record<string, unknown>>();
/** Razorpay answers this many requests with 401 first; every request it gets is counted. */
let unauthorized = 0;
let asked = 0;
let sent: { recipient: { id: string }; tag?: string; message: Record<string, unknown> }[] = [];
let metaAnswer: (() => Response | Promise<Response>) | null = null;

async function fakeFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.hostname === 'api.razorpay.com') {
    asked++;
    if (unauthorized > 0) {
      unauthorized--;
      return Response.json({ error: { code: 'BAD_REQUEST_ERROR' } }, { status: 401 });
    }
    const body = gateway.get(url.pathname.replace(/^\/v1\/(payment_links|orders)\//, ''));
    return body ? Response.json(body, { status: (body.refused as number | undefined) ?? 200 }) : Response.json({ error: { code: 'SERVER_ERROR' } }, { status: 503 });
  }
  if (url.hostname === 'graph.instagram.com' && url.pathname.endsWith('/messages')) {
    const body = JSON.parse(String(init?.body));
    sent.push(body);
    return metaAnswer ? metaAnswer() : Response.json({ recipient_id: body.recipient.id, message_id: `mid.${randomUUID()}` });
  }
  throw new Error(`unexpected request to ${url.hostname}`);
}

const q = async (sql: string, values: unknown[] = []) => (await db.query(sql, values)).rows;
const id = async (sql: string, values: unknown[]) => (await q(sql, values))[0].id as string;
const run = (reminderId: string, m = meta, now?: Date) => withJobScope({ accountId: A, role: 'owner' }, () => handleLinkReminderJob(A, { reminderId }, m, now));
const settings = (sql: string) => q(`UPDATE payment_nudge_settings SET ${sql} WHERE account_id=$1`, [A]);
const remindersOf = (linkId: string) => q('SELECT id::text AS id, slot::int AS slot, status, reason, due_at FROM payment_link_reminders WHERE payment_link_id=$1 ORDER BY slot', [linkId]);
const intentOf = async (linkId: string, slot = 1) => (await q('SELECT id::text AS id, status FROM outbound_intents WHERE idempotency_key=$1', [`${A}:${linkReminderIntentKey(linkId, slot)}`]))[0];
const customerWrote = (conversation: string, at: Date) => q("UPDATE messages SET created_at=$2 WHERE conversation_id=$1 AND sender_type='customer'", [conversation, at]);

/** A payment link made `ageHours` ago for an Instagram customer without a phone number. `as`: how it was written in the chat. */
async function sentLink({ ageHours = 4, as = 'card' as 'card' | 'text' | 'other' | 'none', now = new Date() } = {}) {
  const k = `${seed}${++n}`;
  const contact = await id("INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,'Asha','') RETURNING id::text AS id", [A, admin]);
  const conversation = await id("INSERT INTO conversations(account_id,user_id,contact_id,channel,instagram_account_id) VALUES($1,$2,$3,'instagram',$4) RETURNING id::text AS id", [A, admin, contact, ig]);
  await q("INSERT INTO contact_channel_identities(account_id,contact_id,channel,instagram_account_id,external_id) VALUES($1,$2,'instagram',$3,$4)", [A, contact, ig, `55${k}`]);
  const plink = `plink_I${k}`, reference = `ig_reference${k.padStart(20, '0')}`, url = `https://rzp.io/l/i${k}`;
  const created = new Date(now.getTime() - ageHours * HOUR);
  const linkId = await id(`INSERT INTO payment_links(account_id,provider,provider_link_id,reference_id,short_url,amount_minor,currency,contact_id,conversation_id,status,created_at)
    VALUES($1,'razorpay',$2,$3,$4,50000,'INR',$5,$6,'created',$7) RETURNING id::text AS id`, [A, plink, reference, url, contact, conversation, created]);
  const open = { id: plink, reference_id: reference, status: 'created', amount: 50000, amount_paid: 0, currency: 'INR', short_url: url, payments: null };
  gateway.set(plink, open);
  await q("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,created_at) VALUES($1,$2,'customer','text','hi',$3)", [A, conversation, new Date(now.getTime() - 60_000)]);
  const card = paymentCard('Here you go', as === 'other' ? 'https://rzp.io/l/another' : url)!;
  if (as !== 'none') await q('INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,interactive_payload,created_at) VALUES($1,$2,$3,$4,$5,$6,$7)',
    [A, conversation, 'bot', as === 'text' ? 'text' : 'interactive', as === 'text' ? `Please pay: ${url}` : card.text, as === 'text' ? null : paymentCardPayload(card), new Date(created.getTime() + 1000)]);
  return { id: linkId, url, contact, conversation, igsid: `55${k}`, plink, open };
}
type Sent = Awaited<ReturnType<typeof sentLink>>;
/** The customer opened the checkout: the link has an order now, with these payment attempts (none given: Razorpay cannot read them). */
function opened(link: Sent, attempts?: string[]) {
  const order = `order_${link.plink.slice(6)}`;
  gateway.set(link.plink, { ...link.open, order_id: order });
  if (attempts) gateway.set(`${order}/payments`, { entity: 'collection', count: attempts.length, items: attempts.map((status, i) => ({ id: `pay_${i}${link.plink.slice(6)}`, status })) });
}
async function queued(opts: Parameters<typeof sentLink>[0] = {}) {
  const link = await sentLink(opts);
  await schedulePaymentReminders(A, opts?.now);
  const [row] = await remindersOf(link.id);
  return { ...link, reminderId: row.id as string };
}

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('payment link reminders on Instagram (backlog 352) on PostgreSQL', { timeout: 180_000 }, () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await q('SELECT current_database() AS name'))[0].name)) throw new Error('Requires an isolated test database');
    const [role] = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (role.role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1,$2,'ig reminders','test-only-hash')", [admin, `${admin}@example.invalid`]);
    await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'ig rem A',$3),($2,'ig rem B',$3)", [A, B, admin]);
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$3,'admin'),($2,$3,'owner')", [A, B, admin]);
    ig = await id(`INSERT INTO instagram_accounts(account_id,ig_user_id,username,access_token_enc,scopes,connected_by_user_id) VALUES($1,$2,'shop',$3,$4,$5) RETURNING id::text AS id`,
      [A, `178${seed}`, encrypt('test-only-ig-token'), ['instagram_business_basic', 'instagram_business_manage_messages'], admin]);
    await withTenant({ accountId: A, userId: admin, role: 'owner' }, (tx) => savePaymentProvider(tx, A, { keyId: 'rzp_test_IgRemKey0001', keySecret: 'test-only', webhookSecret: 'test-only-hook' }));
    for (const account of [A, B]) await q("INSERT INTO payment_nudge_settings(account_id,reminders_enabled) VALUES($1,true)", [account]);
  });
  beforeEach(async () => {
    for (const [name, value] of Object.entries(ENV)) vi.stubEnv(name, value);
    vi.stubGlobal('fetch', fakeFetch);
    sent = [];
    metaAnswer = null;
    unauthorized = 0;
    await q(`UPDATE payment_nudge_settings SET reminders_enabled=true, reminders_enabled_at=now()-interval '10 days', reminders_instagram_enabled_at=now()-interval '10 days',
      reminder_gap1_minutes=180, reminder_gap2_minutes=600 WHERE account_id=ANY($1::uuid[])`, [[A, B]]);
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    await q('DELETE FROM payment_links WHERE account_id=$1', [A]);
  });
  afterAll(async () => {
    if (db) {
      await q('DELETE FROM outbound_intents WHERE account_id=ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM auth_users WHERE id=$1', [admin]);
      await db.end();
    }
    await disconnectDatabases();
  });

  it('sends the Pay now card to a customer without a phone number, and the second one after its own gap', async () => {
    const link = await queued();
    expect(await run(link.reminderId)).toBe('sent');
    expect(sent).toHaveLength(1);
    expect(sent[0].recipient).toEqual({ id: link.igsid });
    expect(sent[0]).not.toHaveProperty('tag');
    const payload = (sent[0].message as { attachment: { payload: { text: string; buttons: unknown[] } } }).attachment.payload;
    expect(payload.text).toContain('500');
    expect(payload.text).not.toContain(link.url);
    expect(payload.buttons).toEqual([{ type: 'web_url', title: 'Pay now', url: link.url }]);
    expect(await q("SELECT content_type, status FROM messages WHERE conversation_id=$1 AND interactive_payload->'ig'->>'payment_link'='true' AND message_id LIKE 'mid.%'", [link.conversation]))
      .toEqual([{ content_type: 'interactive', status: 'sent' }]);

    expect(await schedulePaymentReminders(A)).toBe(0);
    await q("UPDATE payment_link_reminders SET sent_at=now()-interval '11 hours' WHERE id=$1", [link.reminderId]);
    expect(await schedulePaymentReminders(A)).toBe(1);
    const [, second] = await remindersOf(link.id);
    expect(await run(second.id)).toBe('sent');
    expect(sent).toHaveLength(2);
  });

  it('finds the plain text form too, but not a card for another link or a link never sent', async () => {
    const text = await sentLink({ as: 'text' });
    const other = await sentLink({ as: 'other' }), none = await sentLink({ as: 'none' });
    expect(await schedulePaymentReminders(A)).toBe(1);
    expect([(await remindersOf(text.id)).length, (await remindersOf(other.id)).length, (await remindersOf(none.id)).length]).toEqual([1, 0, 0]);
  });

  it('leaves a link sent from the inbox alone while that takeover lasts, and reminds once automated replies are resumed', async () => {
    const link = await sentLink({ as: 'none' });
    await sendPaymentLinkMessage({ ...asAdmin, linkId: link.id, message: 'Here you go', intentKey: `test:${link.id}` });
    sent = [];
    expect(await schedulePaymentReminders(A)).toBe(0);
    expect(await remindersOf(link.id)).toEqual([]);
    await q('UPDATE conversations SET bot_paused=false WHERE id=$1', [link.conversation]);
    expect(await schedulePaymentReminders(A)).toBe(1);
    expect(await run((await remindersOf(link.id))[0].id)).toBe('sent');
    expect(sent).toHaveLength(1);
    // The second one waits in the same way.
    await q("UPDATE payment_link_reminders SET sent_at=now()-interval '11 hours' WHERE payment_link_id=$1", [link.id]);
    await q('UPDATE conversations SET bot_paused=true WHERE id=$1', [link.conversation]);
    expect(await schedulePaymentReminders(A)).toBe(0);
    await q('UPDATE conversations SET bot_paused=false WHERE id=$1', [link.conversation]);
    expect(await schedulePaymentReminders(A)).toBe(1);
  });

  it('holds a queued reminder while a person has the chat, and sends it after they hand it back', async () => {
    const link = await queued(), late = await queued();
    for (const { conversation } of [link, late]) await q('UPDATE conversations SET bot_paused=true WHERE id=$1', [conversation]);
    for (const { reminderId } of [link, late]) expect(await run(reminderId)).toBe('held_paused');
    expect((await remindersOf(link.id))[0]).toMatchObject({ status: 'queued', reason: null });
    const [again] = await q("SELECT id::text AS id, run_at FROM jobs WHERE dedupe_key=$1", [`payrem:${link.id}:1:paused:${meta.jobId}`]);
    expect(again.run_at.getTime()).toBeGreaterThan(Date.now() + 25 * 60_000);
    expect(await intentOf(link.id)).toBeUndefined();
    expect(sent).toEqual([]);
    await q('UPDATE conversations SET bot_paused=false WHERE id=$1', [link.conversation]);
    expect(await run(link.reminderId, { ...meta, jobId: again.id })).toBe('sent');
    // Still paused when the window closes: it ends with the reason.
    await customerWrote(late.conversation, new Date(Date.now() - 25 * HOUR));
    expect(await run(late.reminderId, { ...meta, jobId: randomUUID() })).toBe('window_closed');
    expect(sent).toHaveLength(1);
  });

  it('gives up a held reminder once its link is 30 days old, also while the customer keeps writing', async () => {
    const link = await queued();
    await q('UPDATE conversations SET bot_paused=true WHERE id=$1', [link.conversation]);
    expect(await run(link.reminderId)).toBe('held_paused');
    await settings("reminders_enabled_at=now()-interval '40 days', reminders_instagram_enabled_at=now()-interval '40 days'");
    await q("UPDATE payment_links SET created_at=now()-interval '31 days' WHERE id=$1", [link.id]);
    expect(await run(link.reminderId, { ...meta, jobId: randomUUID() })).toBe('link_too_old');
    expect((await remindersOf(link.id))[0]).toMatchObject({ status: 'skipped', reason: 'link_too_old' });
    expect(sent).toEqual([]);
  });

  it('a takeover between the checks and the send holds it too', async () => {
    const link = await queued();
    h.fail = new BotRepliesPausedError();
    expect(await run(link.reminderId)).toBe('held_paused');
    expect((await remindersOf(link.id))[0].status).toBe('queued');
    expect(await intentOf(link.id)).toBeUndefined();
    expect(sent).toEqual([]);
  });

  it('keeps at most ten waiting, without holding back WhatsApp', async () => {
    for (let i = 0; i < 12; i++) await sentLink();
    expect(await schedulePaymentReminders(A)).toBe(10);
    expect(await schedulePaymentReminders(A)).toBe(0);
    const [row] = await q("SELECT id::text AS id FROM payment_link_reminders WHERE account_id=$1 AND status='queued' LIMIT 1", [A]);
    expect(await run(row.id)).toBe('sent');
    const contact = await id("INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,'Ravi',$3) RETURNING id::text AS id", [A, admin, `+9197${seed.slice(-8)}`]);
    const chat = await id('INSERT INTO conversations(account_id,user_id,contact_id) VALUES($1,$2,$3) RETURNING id::text AS id', [A, admin, contact]);
    const whatsapp = await id(`INSERT INTO payment_links(account_id,provider,provider_link_id,reference_id,short_url,amount_minor,currency,contact_id,conversation_id,status,created_at)
      VALUES($1,'razorpay',$2,$3,'https://rzp.io/l/wa',50000,'INR',$4,$5,'created',now()-interval '4 hours') RETURNING id::text AS id`, [A, `plink_W${seed}`, `wa_reference${seed}0000000`, contact, chat]);
    await q("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text) VALUES($1,$2,'agent','text','Pay: https://rzp.io/l/wa')", [A, chat]);
    expect(await schedulePaymentReminders(A)).toBe(2);
    expect(await remindersOf(whatsapp)).toHaveLength(1);
  });

  it('counts reminders held for quiet hours as waiting, but not those of chats the team has', async () => {
    vi.stubEnv('SEND_GUARD_ENABLED', 'true');
    const held = [];
    for (let i = 0; i < 10; i++) held.push(await sentLink({ now: NIGHT }));
    expect(await schedulePaymentReminders(A, NIGHT)).toBe(10);
    for (const link of held) expect(await run((await remindersOf(link.id))[0].id, meta, NIGHT)).toBe('held_quiet_hours');
    const next = await sentLink({ now: NIGHT });
    expect(await schedulePaymentReminders(A, NIGHT)).toBe(0);
    await q('UPDATE conversations SET bot_paused=true WHERE id=$1', [held[0].conversation]);
    expect(await schedulePaymentReminders(A, NIGHT)).toBe(1);
    expect(await remindersOf(next.id)).toHaveLength(1);
  });

  it('leaves out links made before "Also on Instagram" was turned on, for both reminders', async () => {
    const link = await queued();
    expect(await run(link.reminderId)).toBe('sent');
    await q("UPDATE payment_link_reminders SET sent_at=now()-interval '11 hours' WHERE id=$1", [link.reminderId]);
    await settings("reminders_instagram_enabled_at=now()-interval '1 hour'");
    await sentLink();
    expect(await schedulePaymentReminders(A)).toBe(0);
  });

  it('drops a waiting reminder when the setting was turned off and on again after the link was made', async () => {
    const link = await queued();
    await settings('reminders_instagram_enabled_at=now()');
    expect(await run(link.reminderId)).toBe('disabled');
    // The same when all payment reminders were, which leaves the Instagram time as it was.
    await settings("reminders_instagram_enabled_at=now()-interval '10 days'");
    const other = await queued();
    await settings('reminders_enabled_at=now()');
    expect(await run(other.reminderId)).toBe('disabled');
    expect(sent).toEqual([]);
  });

  it('sends nothing with the setting or a switch off, also for a reminder already queued', async () => {
    const link = await sentLink();
    await settings('reminders_instagram_enabled_at=NULL');
    expect(await schedulePaymentReminders(A)).toBe(0);
    await settings("reminders_instagram_enabled_at=now()-interval '10 days'");
    for (const name of ['INSTAGRAM_PAYMENT_REMINDERS_ENABLED', 'INSTAGRAM_ENABLED', 'PAYMENT_REMINDERS_ENABLED']) {
      vi.stubEnv(name, '');
      expect(await schedulePaymentReminders(A)).toBe(0);
      vi.stubEnv(name, 'true');
    }
    expect(await schedulePaymentReminders(A)).toBe(1);
    vi.stubEnv('INSTAGRAM_PAYMENT_REMINDERS_ENABLED', '');
    const [row] = await remindersOf(link.id);
    expect(await run(row.id)).toBe('disabled');
    expect(sent).toEqual([]);
  });

  it('never leaves the 24-hour window, not even as a human agent', async () => {
    const link = await queued();
    await customerWrote(link.conversation, new Date(Date.now() - 25 * HOUR));
    expect(await run(link.reminderId)).toBe('window_closed');
    expect((await remindersOf(link.id))[0]).toMatchObject({ status: 'skipped', reason: 'window_closed' });
    expect(await intentOf(link.id)).toBeUndefined();
    // Nor after a click-to-Direct ad, which gives other automated messages seven days.
    vi.stubEnv('INSTAGRAM_CTD_WINDOW_ENABLED', 'true');
    const ad = await queued();
    await customerWrote(ad.conversation, new Date(Date.now() - 25 * HOUR));
    await q("UPDATE messages SET interactive_payload=$2 WHERE conversation_id=$1 AND sender_type='customer'", [ad.conversation, { ig: { referral: { source: 'ADS' } } }]);
    expect(await run(ad.reminderId)).toBe('window_closed');
    expect(sent).toEqual([]);
  });

  it('waits for quiet hours, then sends, or skips when the window closed meanwhile', async () => {
    vi.stubEnv('SEND_GUARD_ENABLED', 'true');
    const [closes, stays] = [await queued({ now: NIGHT }), await queued({ now: NIGHT })];
    for (const link of [closes, stays]) {
      expect(await run(link.reminderId, meta, NIGHT)).toBe('held_quiet_hours');
      expect((await remindersOf(link.id))[0]).toMatchObject({ status: 'queued', due_at: OPEN });
    }
    await customerWrote(closes.conversation, new Date(OPEN.getTime() - 25 * HOUR));
    expect(await run(closes.reminderId, meta, OPEN)).toBe('window_closed');
    expect((await remindersOf(closes.id))[0]).toMatchObject({ status: 'skipped', reason: 'window_closed' });
    expect(sent).toEqual([]);
    vi.stubEnv('SEND_GUARD_ENABLED', '');
    await customerWrote(stays.conversation, new Date(Date.now() - 60_000));
    expect(await run(stays.reminderId)).toBe('sent');
  });

  it('asks the provider first: a link paid there gets nothing, and no answer means no reminder yet', async () => {
    const paid = await queued();
    gateway.set(paid.plink, { ...paid.open, status: 'paid', amount_paid: 50000, payments: [{ payment_id: `pay_${paid.plink.slice(6)}`, amount: 50000, status: 'captured' }] });
    expect(await run(paid.reminderId)).toBe('link_closed');
    expect((await remindersOf(paid.id))[0]).toMatchObject({ status: 'skipped', reason: 'link_closed' });
    expect((await q('SELECT status FROM payment_links WHERE id=$1', [paid.id]))[0].status).toBe('paid');

    const down = await queued();
    gateway.delete(down.plink);
    await expect(run(down.reminderId)).rejects.toThrow();
    expect((await remindersOf(down.id))[0].status).toBe('queued');
    expect(await run(down.reminderId, { ...meta, attempts: 5 })).toBe('check_failed');
    expect((await remindersOf(down.id))[0]).toMatchObject({ status: 'failed', reason: 'check_failed' });
    expect(sent).toEqual([]);
  });

  it('goes only when the provider clearly says unpaid with every attempt failed', async () => {
    // Razorpay lists only captured payments on the link itself (`payments` is null until then): the other attempts are on its order.
    const answers: ((link: Sent) => unknown)[] = [
      (l) => opened(l, ['authorized']), (l) => opened(l, ['created']), (l) => opened(l, ['failed', 'authorized']), (l) => opened(l, ['something_new']),
      (l) => gateway.set(l.plink, { ...l.open, status: 'something_new' }),
      // An entry we cannot read is not "no attempts".
      (l) => gateway.set(l.plink, { ...l.open, payments: [{ payment_id: 'other-id', amount: 50000, status: 'failed' }] }),
      (l) => gateway.set(l.plink, { ...l.open, payments: { items: [] } }),
    ];
    for (const answer of answers) {
      const link = await queued();
      answer(link);
      expect(await run(link.reminderId)).toBe('payment_pending');
      expect((await remindersOf(link.id))[0]).toMatchObject({ status: 'skipped', reason: 'payment_pending' });
    }
    expect(sent).toEqual([]);
    for (const attempts of [['failed', 'failed'], []]) {
      const link = await queued();
      opened(link, attempts);
      expect(await run(link.reminderId)).toBe('sent');
    }
  });

  it("sends nothing when the order's payments cannot be read", async () => {
    const down = await queued();
    opened(down);
    await expect(run(down.reminderId)).rejects.toThrow();
    expect((await remindersOf(down.id))[0].status).toBe('queued');
    expect(await run(down.reminderId, { ...meta, attempts: 5 })).toBe('check_failed');
    const odd = await queued();
    gateway.set(odd.plink, { ...odd.open, order_id: 'not-an-order' });
    expect(await run(odd.reminderId)).toBe('provider_rejected');
    expect(sent).toEqual([]);
  });

  it('asks once more after refused keys, then gives up', async () => {
    const link = await queued(), wrong = await queued();
    unauthorized = 1; // e.g. a PayU token that ended early: the refusal forgets it
    expect(await run(link.reminderId)).toBe('sent');
    unauthorized = 5;
    asked = 0;
    expect(await run(wrong.reminderId)).toBe('provider_auth');
    expect(asked).toBe(2);
    expect((await remindersOf(wrong.id))[0]).toMatchObject({ status: 'failed', reason: 'provider_auth' });
    expect(sent).toHaveLength(1);
  });

  it('gives up at once when the provider refuses or is disconnected', async () => {
    const refused = await queued();
    gateway.set(refused.plink, { refused: 400 });
    expect(await run(refused.reminderId)).toBe('provider_rejected');
    expect((await remindersOf(refused.id))[0]).toMatchObject({ status: 'failed', reason: 'provider_rejected' });
    const gone = await queued();
    await q("UPDATE payment_links SET provider='payu' WHERE id=$1", [gone.id]); // never connected here
    expect(await run(gone.reminderId)).toBe('not_connected');
    expect(sent).toEqual([]);
  });

  it.each([
    ['the link was paid', (link: Sent) => q("UPDATE payment_links SET status='paid', paid_at=now() WHERE id=$1", [link.id]), 'skipped', 'link_closed', 'failed'],
    ['the customer opted out', (link: Sent) => q('UPDATE contacts SET instagram_opted_out_at=now() WHERE id=$1', [link.contact]), 'skipped', 'opted_out', 'failed'],
    ['the chat was deleted', (link: Sent) => q('DELETE FROM conversations WHERE id=$1', [link.conversation]), 'blocked', 'no_address', undefined],
  ])('sends nothing when %s between the checks and the send', async (_name, change, status, code, intent) => {
    const link = await queued();
    h.between = () => change(link);
    expect(await run(link.reminderId)).toBe(code);
    expect((await remindersOf(link.id))[0]).toMatchObject({ status, reason: code });
    expect((await intentOf(link.id))?.status).toBe(intent);
    expect(sent).toEqual([]);
  });

  it('records an unclear send for staff and never repeats it by itself', async () => {
    const link = await queued();
    metaAnswer = () => { throw new Error('socket hang up'); };
    await expect(run(link.reminderId)).rejects.toThrow();
    metaAnswer = null;
    expect(await run(link.reminderId, { ...meta, attempts: 5 })).not.toBe('sent');
    expect((await remindersOf(link.id))[0]).toMatchObject({ status: 'outcome_unknown', reason: 'uncertain' });
    expect(sent).toHaveLength(1);
    const item = (await listNeedsReview(asAdmin)).items.find((i) => i.contact?.id === link.contact)!;
    expect(item).toMatchObject({ conversation_id: link.conversation });
    await resolveNeedsReview(asAdmin, item.id, 'send_again');
    expect(await run(link.reminderId)).toBe('sent');
    expect(sent).toHaveLength(2);

    const refused = await queued();
    metaAnswer = () => Response.json({ error: { message: 'refused', code: 10 } }, { status: 400 });
    expect(await run(refused.reminderId)).toBe('provider_rejected');
    expect((await remindersOf(refused.id))[0].status).toBe('failed');
  });

  it('sends once when several workers run at the same time', async () => {
    const link = await sentLink();
    const counts = await Promise.all([1, 2, 3].map(() => schedulePaymentReminders(A)));
    expect(counts.reduce((a, b) => a + b, 0)).toBe(1);
    const [row] = await remindersOf(link.id);
    await Promise.allSettled([run(row.id), run(row.id)]);
    await run(row.id);
    expect(sent).toHaveLength(1);
    expect((await remindersOf(link.id))[0].status).toBe('sent');
  });

  it('respects a block and both opt-outs', async () => {
    for (const [change, code] of [['blocked_at=now()', 'contact_blocked'], ['instagram_opted_out_at=now()', 'opted_out'], ['opted_out_at=now()', 'opted_out']]) {
      const link = await queued();
      await q(`UPDATE contacts SET ${change} WHERE id=$1`, [link.contact]);
      expect(await run(link.reminderId)).toBe(code);
      expect((await remindersOf(link.id))[0]).toMatchObject({ status: 'skipped', reason: code });
    }
    expect(sent).toEqual([]);
  });

  it('closes the reminder of a deleted chat without writing anywhere else', async () => {
    const link = await queued();
    await q('DELETE FROM conversations WHERE id=$1', [link.conversation]);
    expect(await run(link.reminderId)).toBe('channel');
    expect((await remindersOf(link.id))[0]).toMatchObject({ status: 'skipped', reason: 'channel' });
    expect(sent).toEqual([]);
    expect(await schedulePaymentReminders(A)).toBe(0);
  });

  it('writes nothing into a chat that waits to be deleted, so it does go; a cleared chat still gets its reminder until the job runs', async () => {
    const link = await queued(), cleared = await queued();
    const ctx = { accountId: A, userId: admin, role: 'admin' as const };
    expect(await requestChatDelete(ctx, link.conversation, 'delete')).toBe(true);
    expect(await requestChatDelete(ctx, cleared.conversation, 'clear')).toBe(true);
    expect(await run(link.reminderId)).toBe('channel');
    expect((await remindersOf(link.id))[0]).toMatchObject({ status: 'skipped', reason: 'channel' });
    expect(sent).toEqual([]);
    const [job] = await q("SELECT id::text AS id, payload FROM jobs WHERE type='inbox.chat_delete' AND payload->>'conversationId'=$1", [link.conversation]);
    expect(await runChatDelete(A, job.payload, job.id)).toBe('deleted');
    expect(await run(cleared.reminderId)).toBe('sent');
  });

  it('goes to a chat the customer wrote in again after it was asked to be deleted', async () => {
    const link = await queued();
    await requestChatDelete({ accountId: A, userId: admin, role: 'admin' }, link.conversation, 'delete');
    await q("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text) VALUES($1,$2,'customer','text','still there?')", [A, link.conversation]);
    expect(await run(link.reminderId)).toBe('sent');
  });

  it('stays inside its workspace', async () => {
    const link = await queued();
    expect(await handleLinkReminderJob(B, { reminderId: link.reminderId }, meta)).toBe('missing');
    expect(await schedulePaymentReminders(B)).toBe(0);
    expect(sent).toEqual([]);
  });

  it('saves "Also on Instagram" with its own start, and does not know it while the switch is off', async () => {
    const reminders = { enabled: true, gap1_minutes: 180, gap2_minutes: null, template: null };
    const since = async () => (await q('SELECT reminders_instagram_enabled_at AS at FROM payment_nudge_settings WHERE account_id=$1', [A]))[0].at as Date | null;
    await settings('reminders_instagram_enabled_at=NULL');
    expect((await getPaymentNudges(asAdmin)).reminders.instagram).toBe(false);
    expect((await savePaymentNudges(asAdmin, { reminders: { ...reminders, instagram: true } })).reminders.instagram).toBe(true);
    const first = await since();
    expect(first!.getTime()).toBeGreaterThan(Date.now() - 60_000);
    await savePaymentNudges(asAdmin, { reminders: { ...reminders, instagram: true } });
    await savePaymentNudges(asAdmin, { reminders }); // an older page that does not know the field
    expect(await since()).toEqual(first);
    await expect(savePaymentNudges({ ...asAdmin, role: 'agent' }, { reminders: { ...reminders, instagram: false } })).rejects.toThrow();
    vi.stubEnv('INSTAGRAM_PAYMENT_REMINDERS_ENABLED', '');
    expect((await getPaymentNudges(asAdmin)).reminders).toEqual(reminders);
    await expect(savePaymentNudges(asAdmin, { reminders: { ...reminders, instagram: false } })).rejects.toMatchObject({ code: 'unavailable' });
    expect(await since()).toEqual(first);
    vi.stubEnv('INSTAGRAM_PAYMENT_REMINDERS_ENABLED', 'true');
    expect((await savePaymentNudges(asAdmin, { reminders: { ...reminders, instagram: false } })).reminders.instagram).toBe(false);
    expect(await since()).toBeNull();
  });
});
