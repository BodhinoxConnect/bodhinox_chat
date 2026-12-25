import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/** Runs once between the reminder's checks and its send. */
const h = vi.hoisted(() => ({ between: null as (() => Promise<unknown>) | null }));
vi.mock('@/lib/whatsapp/bot-pause', async (original) => {
  const real = await original<typeof import('@/lib/whatsapp/bot-pause')>();
  return { ...real, assertBotRepliesEnabled: async (accountId: string, conversationId: string) => {
    await real.assertBotRepliesEnabled(accountId, conversationId);
    const between = h.between;
    h.between = null;
    await between?.();
  } };
});

import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { withJobScope } from '@/lib/jobs/scope';
import { listNeedsReview, resolveNeedsReview } from '@/lib/needs-review/review';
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
/** What Razorpay says about each link, and what reached Instagram. */
const gateway = new Map<string, Record<string, unknown>>();
let sent: { recipient: { id: string }; tag?: string; message: Record<string, unknown> }[] = [];
let metaAnswer: (() => Response | Promise<Response>) | null = null;

async function fakeFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.hostname === 'api.razorpay.com') {
    const body = gateway.get(url.pathname.replace('/v1/payment_links/', ''));
    return body ? Response.json(body) : Response.json({ error: { code: 'SERVER_ERROR' } }, { status: 503 });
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
  const open = { id: plink, reference_id: reference, status: 'created', amount: 50000, amount_paid: 0, currency: 'INR', short_url: url, payments: [] };
  gateway.set(plink, open);
  await q("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,created_at) VALUES($1,$2,'customer','text','hi',$3)", [A, conversation, new Date(now.getTime() - 60_000)]);
  const card = paymentCard('Here you go', as === 'other' ? 'https://rzp.io/l/another' : url)!;
  if (as !== 'none') await q('INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,interactive_payload,created_at) VALUES($1,$2,$3,$4,$5,$6,$7)',
    [A, conversation, 'bot', as === 'text' ? 'text' : 'interactive', as === 'text' ? `Please pay: ${url}` : card.text, as === 'text' ? null : paymentCardPayload(card), new Date(created.getTime() + 1000)]);
  return { id: linkId, url, contact, conversation, igsid: `55${k}`, plink, open };
}
type Sent = Awaited<ReturnType<typeof sentLink>>;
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

  it('finds a link sent from the inbox, and holds the reminder while that takeover lasts', async () => {
    const link = await sentLink({ as: 'none' });
    await sendPaymentLinkMessage({ ...asAdmin, linkId: link.id, message: 'Here you go', intentKey: `test:${link.id}` });
    sent = [];
    expect(await schedulePaymentReminders(A)).toBe(1);
    const [row] = await remindersOf(link.id);
    expect(await run(row.id)).toBe('bot_paused');
    expect((await remindersOf(link.id))[0]).toMatchObject({ status: 'blocked', reason: 'bot_paused' });
    expect(await intentOf(link.id)).toBeUndefined();
    // Automated replies turned on again before the reminder is due: it goes.
    const resumed = await queued();
    await q('UPDATE conversations SET bot_paused=true WHERE id=$1', [resumed.conversation]);
    await q('UPDATE conversations SET bot_paused=false WHERE id=$1', [resumed.conversation]);
    expect(await run(resumed.reminderId)).toBe('sent');
    expect(sent).toHaveLength(1);
  });

  it('leaves out links made before "Also on Instagram" was turned on, for both reminders', async () => {
    const link = await queued();
    expect(await run(link.reminderId)).toBe('sent');
    await q("UPDATE payment_link_reminders SET sent_at=now()-interval '11 hours' WHERE id=$1", [link.reminderId]);
    await settings("reminders_instagram_enabled_at=now()-interval '1 hour'");
    await sentLink();
    expect(await schedulePaymentReminders(A)).toBe(0);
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
    gateway.set(paid.plink, { ...paid.open, status: 'paid', amount_paid: 50000, payments: [{ payment_id: `pay_${paid.plink}`, amount: 50000, status: 'captured' }] });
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
