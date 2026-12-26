import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// ie-f on PostgreSQL: reminders for unpaid payment links. The WhatsApp senders are the only fakes, and like the real ones they run the
// beforeSend check directly before the "provider call"; links, reminders, intents, jobs and RLS are real.
const h = vi.hoisted(() => ({ text: vi.fn(), template: vi.fn(), accepted: [] as Record<string, unknown>[] }));
vi.mock('@/lib/automations/meta-send', () => ({ engineSendText: h.text, engineSendTemplate: h.template, engineSendInteractive: vi.fn() }));

import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { withJobScope } from '@/lib/jobs/scope';
import { listNeedsReview, resolveNeedsReview } from '@/lib/needs-review/review';
import { BotRepliesPausedError } from '@/lib/whatsapp/bot-pause-error';
import { MetaApiError } from '@/lib/whatsapp/meta-api';
import { codPrepaidReference } from './cod-prepaid-rules';
import { linkReminderIntentKey } from './link-reminder-queue';
import { handleLinkReminderJob, schedulePaymentReminders } from './link-reminders';
import { getPaymentNudges, savePaymentNudges } from './nudge-settings';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;
process.env.ENCRYPTION_KEY ??= 'a'.repeat(64);

const A = randomUUID(), B = randomUUID(), admin = randomUUID(), agent = randomUUID(), number = randomUUID();
const asAdmin = { accountId: A, userId: admin, role: 'admin' as const };
const asAgent = { accountId: A, userId: agent, role: 'agent' as const };
const asB = { accountId: B, userId: admin, role: 'owner' as const };
const seed = String(Date.now()).slice(-7);
const meta = { jobId: randomUUID(), attempts: 1, maxAttempts: 5 };
const LAST = { ...meta, attempts: 5 };
const HOUR = 3_600_000;
const NIGHT = new Date(`${new Date(Date.now() + 86_400_000).toISOString().slice(0, 10)}T16:30:00.000Z`);
const OPEN = new Date(NIGHT.getTime() + 11 * HOUR);
let db: pg.Client;
let phones = 0;

const q = async (sql: string, values: unknown[] = []) => (await db.query(sql, values)).rows;
const worker = <T,>(fn: (tx: TenantTransaction) => Promise<T>, accountId = A) => withTenant({ accountId, role: 'owner' }, fn, getWorkerPrisma());
const run = (reminderId: string, m = meta, now?: Date) => withJobScope({ accountId: A, role: 'owner' }, () => handleLinkReminderJob(A, { reminderId }, m, now));
const settings = (sql: string) => q(`UPDATE payment_nudge_settings SET ${sql} WHERE account_id=$1`, [A]);
const remindersOf = (linkId: string) => q('SELECT id::text AS id, slot::int AS slot, status, reason, sent_at, due_at FROM payment_link_reminders WHERE payment_link_id=$1 ORDER BY slot', [linkId]);
const jobsOf = (reminderId: string) => q("SELECT id::text AS id, dedupe_key, run_at FROM jobs WHERE type='payments.link_reminder' AND payload->>'reminderId'=$1", [reminderId]);
const intent = async (linkId: string, slot = 1) => (await q('SELECT status FROM outbound_intents WHERE idempotency_key=$1', [`${A}:${linkReminderIntentKey(linkId, slot)}`]))[0]?.status;

interface Sent { id: string; url: string; contact: string; conversation: string }
/** A payment link made `ageHours` ago and written in its chat by the team. */
async function sentLink({ ageHours = 4, channel = 'whatsapp', written = true, now = new Date(), over = {} as Record<string, unknown> } = {}): Promise<Sent> {
  const contact = (await q("INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,'Asha',$3) RETURNING id::text AS id", [A, admin, `+9197${seed}${phones++}`]))[0].id;
  const conversation = (await q('INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id) VALUES($1,$2,$3,$4) RETURNING id::text AS id', [A, admin, contact, number]))[0].id;
  const id = randomUUID();
  const url = `https://rzp.io/l/r${id.slice(0, 8)}`;
  const created = new Date(now.getTime() - ageHours * HOUR);
  const row: Record<string, unknown> = { id, account_id: A, provider: 'razorpay', provider_link_id: `plink_R${id.slice(0, 8)}`, reference_id: `rem_${id.replaceAll('-', '')}`,
    short_url: url, amount_minor: 50_000, currency: 'INR', description: 'Consultation', contact_id: contact, conversation_id: conversation, status: 'created', created_at: created, ...over };
  const keys = Object.keys(row);
  await q(`INSERT INTO payment_links(${keys.join(',')}) VALUES(${keys.map((_, i) => `$${i + 1}`).join(',')})`, Object.values(row));
  await q("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,created_at) VALUES($1,$2,'customer','text','hi',$3)", [A, conversation, new Date(now.getTime() - 60_000)]);
  if (written) await q("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,created_at) VALUES($1,$2,'agent','text',$3,$4)",
    [A, conversation, `Please pay here: ${url}`, new Date(created.getTime() + 1000)]);
  if (channel === 'instagram') {
    const ig = (await q("INSERT INTO instagram_accounts(account_id,ig_user_id,username,access_token_enc,connected_by_user_id) VALUES($1,$2,'shop','test-only',$3) RETURNING id", [A, `17841${seed}${phones}`, admin]))[0].id;
    await q("UPDATE conversations SET channel='instagram', whatsapp_config_id=NULL, instagram_account_id=$2 WHERE id=$1", [conversation, ig]);
  }
  return { id, url, contact, conversation };
}
/** A sent link with its first reminder queued. */
async function queued(opts: Parameters<typeof sentLink>[0] = {}): Promise<Sent & { reminderId: string }> {
  const link = await sentLink(opts);
  await schedulePaymentReminders(A, opts?.now);
  const [row] = await remindersOf(link.id);
  return { ...link, reminderId: row.id };
}

// Backlog 352: the same with "Also on Instagram" on; nothing about WhatsApp changes.
describe.skipIf(!ownerUrl || !appUrl || !workerUrl).each(['off', 'on'])('payment link reminders (ie-f) on PostgreSQL, Instagram reminders %s', { timeout: 180_000 }, (instagram) => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await db.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const role = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (role[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'ie-f', 'test-only-hash' FROM unnest($1::uuid[]) x", [[admin, agent]]);
    await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'ie-f rem A',$3),($2,'ie-f rem B',$3)", [A, B, admin]);
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$3,'admin'),($1,$4,'agent'),($2,$3,'owner')", [A, B, admin, agent]);
    await q("INSERT INTO whatsapp_config(id,account_id,user_id,phone_number_id,access_token,status,is_default) VALUES($1,$2,$3,$4,'test-token','connected',true)", [number, A, admin, `pn-${A}`]);
    await q(`INSERT INTO message_templates(account_id,user_id,name,language,category,status,body_text) VALUES
      ($1,$2,'pay_reminder','en','Utility','APPROVED','Hi {{1}}, {{2}}: {{3}} at {{4}}'), ($1,$2,'pay_now','en','Marketing','APPROVED','Hi {{1}}')`, [A, admin]);
    await q("INSERT INTO payment_nudge_settings(account_id,reminders_enabled,reminders_enabled_at) VALUES($1,true,now()-interval '10 days')", [A]);
  });
  beforeEach(async () => {
    vi.stubEnv('PAYMENT_REMINDERS_ENABLED', 'true');
    vi.stubEnv('INSTAGRAM_PAYMENT_REMINDERS_ENABLED', instagram === 'on' ? 'true' : '');
    vi.stubEnv('INSTAGRAM_ENABLED', 'true');
    vi.stubEnv('SEND_GUARD_ENABLED', '');
    h.accepted.length = 0;
    const send = async (args: { beforeSend?: () => Promise<void> }) => {
      await args.beforeSend?.();
      h.accepted.push(args);
      return { whatsapp_message_id: `wamid.${h.accepted.length}` };
    };
    h.text.mockReset().mockImplementation(send);
    h.template.mockReset().mockImplementation(send);
    await settings(`reminders_enabled=true, reminders_enabled_at=now()-interval '10 days', reminder_gap1_minutes=180, reminder_gap2_minutes=1440,
      reminder_template_name=NULL, reminder_template_language=NULL, reminders_instagram_enabled_at=now()-interval '10 days'`);
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await q('DELETE FROM payment_links WHERE account_id=$1', [A]);
  });
  afterAll(async () => {
    if (db) {
      await q('DELETE FROM outbound_intents WHERE account_id=ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[admin, agent]]);
      await db.end();
    }
    await disconnectDatabases();
  });

  it('reminds twice at most, with the amount and the link', async () => {
    const link = await queued();
    expect(await remindersOf(link.id)).toEqual([expect.objectContaining({ slot: 1, status: 'queued' })]);
    expect(await jobsOf(link.reminderId)).toEqual([expect.objectContaining({ dedupe_key: `payrem:${link.id}:1` })]);
    expect(await run(link.reminderId)).toBe('sent');
    expect(h.accepted[0]).toMatchObject({ accountId: A, contactId: link.contact, conversationId: link.conversation, serviceMessage: true });
    expect(h.accepted[0].text).toContain(link.url);
    expect(h.accepted[0].text).toContain('500');
    expect(await run(link.reminderId)).toBe('already_settled');
    // The second waits for its own gap after the first was sent.
    expect(await schedulePaymentReminders(A)).toBe(0);
    await q("UPDATE payment_link_reminders SET sent_at=now()-interval '25 hours' WHERE id=$1", [link.reminderId]);
    expect(await schedulePaymentReminders(A)).toBe(1);
    const second = (await remindersOf(link.id))[1];
    expect(await run(second.id)).toBe('sent');
    await q("UPDATE payment_link_reminders SET sent_at=now()-interval '9 days' WHERE payment_link_id=$1", [link.id]);
    expect(await schedulePaymentReminders(A)).toBe(0);
    expect(h.accepted).toHaveLength(2);
  });

  it('queues and sends one per slot when sweeps and jobs run at the same time', async () => {
    const link = await sentLink();
    const counts = await Promise.all([1, 2, 3].map(() => schedulePaymentReminders(A)));
    expect(counts.reduce((a, b) => a + b, 0)).toBe(1);
    const [row] = await remindersOf(link.id);
    await Promise.allSettled([run(row.id), run(row.id), run(row.id)]);
    expect(h.accepted).toHaveLength(1);
    await run(row.id);
    expect((await remindersOf(link.id))[0].status).toBe('sent');
    expect(h.accepted).toHaveLength(1);
  });

  it('still reminds on WhatsApp while ten Instagram reminders wait for quiet hours', async () => {
    const chat = await sentLink({ channel: 'instagram' });
    for (let i = 0; i < 10; i++) {
      const held = await sentLink({ over: { contact_id: chat.contact, conversation_id: chat.conversation } });
      await q("INSERT INTO payment_link_reminders(account_id,payment_link_id,slot,due_at) VALUES($1,$2,1,now()+interval '6 hours')", [A, held.id]);
    }
    const link = await sentLink();
    expect(await schedulePaymentReminders(A)).toBe(1); // no eleventh Instagram one
    expect(await remindersOf(chat.id)).toEqual([]);
    expect(await run((await remindersOf(link.id))[0].id)).toBe('sent');
    expect(h.accepted).toEqual([expect.objectContaining({ conversationId: link.conversation })]);
  });

  it('sends nothing for a link paid while the reminder waited', async () => {
    const link = await queued();
    await q("UPDATE payment_links SET status='paid', paid_at=now() WHERE id=$1", [link.id]);
    expect(await run(link.reminderId)).toBe('link_closed');
    expect((await remindersOf(link.id))[0]).toMatchObject({ status: 'skipped', reason: 'link_closed' });
    expect(await intent(link.id)).toBeUndefined();
    expect(h.text).not.toHaveBeenCalled();
  });

  it('sends nothing for a link paid between the checks and the send', async () => {
    const link = await queued();
    const send = h.text.getMockImplementation()!;
    h.text.mockImplementationOnce(async (args) => {
      await q("UPDATE payment_links SET status='paid', paid_at=now() WHERE id=$1", [link.id]);
      return send(args);
    });
    expect(await run(link.reminderId)).toBe('link_closed');
    expect((await remindersOf(link.id))[0]).toMatchObject({ status: 'skipped', reason: 'link_closed' });
    expect(await intent(link.id)).toBe('failed');
    expect(h.accepted).toEqual([]);
  });

  it.each([
    ['cancelled', "status='cancelled'", 'link_closed'],
    ['about to expire', "expires_at=now()+interval '3 minutes'", 'link_expired'],
  ])('sends nothing for a link that is %s, and never a second reminder', async (_name, change, code) => {
    const link = await queued();
    await q(`UPDATE payment_links SET ${change} WHERE id=$1`, [link.id]);
    expect(await run(link.reminderId)).toBe(code);
    await q("UPDATE payment_links SET status='created', expires_at=NULL WHERE id=$1", [link.id]);
    expect(await schedulePaymentReminders(A, new Date(Date.now() + 48 * HOUR))).toBe(0);
    expect(h.accepted).toEqual([]);
  });

  it('sends nothing once the order was paid another way or cancelled', async () => {
    for (const change of ['paid_at=now()', 'paid_at=now(), amount_paid_minor=50000', "status='cancelled'"]) {
      const link = await queued();
      const orderId = randomUUID();
      await q(`INSERT INTO orders(id,account_id,source,contact_id,currency,subtotal_minor,total_minor,status) VALUES($1,$2,'manual',$3,'INR',50000,50000,'confirmed')`, [orderId, A, link.contact]);
      await q('UPDATE payment_links SET order_id=$2 WHERE id=$1', [link.id, orderId]);
      await q(`UPDATE orders SET ${change} WHERE id=$1`, [orderId]);
      expect(await run(link.reminderId)).toBe('order_closed');
    }
    expect(h.accepted).toEqual([]);
  });

  it('still reminds of the balance of a paid order that owes more after an edit', async () => {
    const link = await queued();
    const orderId = randomUUID();
    await q(`INSERT INTO orders(id,account_id,source,contact_id,currency,subtotal_minor,total_minor,amount_paid_minor,paid_at,status)
      VALUES($1,$2,'manual',$3,'INR',90000,90000,40000,now(),'paid')`, [orderId, A, link.contact]);
    await q('UPDATE payment_links SET order_id=$2 WHERE id=$1', [link.id, orderId]);
    expect(await run(link.reminderId)).toBe('sent');
    expect(h.accepted).toHaveLength(1);
  });

  it('leaves out links that are not due or not for it', async () => {
    await sentLink({ ageHours: 2 }); // not due yet
    await sentLink({ ageHours: 24 * 11 }); // made before the reminders were turned on
    await sentLink({ written: false }); // never sent in the chat
    if (instagram === 'off') await sentLink({ channel: 'instagram' });
    await sentLink({ over: { expires_at: new Date(Date.now() + 5 * 60_000) } });
    await sentLink({ over: { status: 'paid' } });
    // The link of a pay-now offer ends by itself.
    const orderId = randomUUID();
    await q(`INSERT INTO orders(id,account_id,source,currency,subtotal_minor,total_minor,status,payment_method) VALUES($1,$2,'storefront','INR',50000,50000,'confirmed','cod')`, [orderId, A]);
    await q(`INSERT INTO cod_prepaid_offers(id,account_id,order_id,reference_id,currency,order_due_minor,percent_bps,discount_minor,amount_minor,expires_at)
      VALUES(gen_random_uuid(),$1,$2,$3,'INR',50000,500,2500,47500,now()+interval '6 hours')`, [A, orderId, codPrepaidReference(orderId)]);
    await sentLink({ over: { reference_id: codPrepaidReference(orderId) } });
    expect(await schedulePaymentReminders(A)).toBe(0);
    expect(await q('SELECT 1 FROM payment_link_reminders WHERE account_id=$1', [A])).toEqual([]);
  });

  it('does nothing with the switch off, or while the workspace has it off', async () => {
    const link = await sentLink();
    vi.stubEnv('PAYMENT_REMINDERS_ENABLED', '');
    expect(await schedulePaymentReminders(A)).toBe(0);
    vi.stubEnv('PAYMENT_REMINDERS_ENABLED', 'true');
    await settings('reminders_enabled=false');
    expect(await schedulePaymentReminders(A)).toBe(0);
    expect(await remindersOf(link.id)).toEqual([]);
    // Turned off after the job was queued: the job ends without sending.
    await settings('reminders_enabled=true');
    const late = await queued();
    vi.stubEnv('PAYMENT_REMINDERS_ENABLED', '');
    expect(await run(late.reminderId)).toBe('disabled');
    expect(h.accepted).toEqual([]);
  });

  it('respects a block and an opt-out, but not an agent\'s takeover', async () => {
    for (const [change, code] of [['blocked_at=now()', 'contact_blocked'], ['opted_out_at=now()', 'opted_out']]) {
      const link = await queued();
      await q(`UPDATE contacts SET ${change} WHERE id=$1`, [link.contact]);
      expect(await run(link.reminderId)).toBe(code);
      expect((await remindersOf(link.id))[0].status).toBe('skipped');
    }
    const taken = await queued();
    await q('UPDATE conversations SET bot_paused=true WHERE id=$1', [taken.conversation]);
    expect(await run(taken.reminderId)).toBe('sent');
    expect(h.accepted).toHaveLength(1);
  });

  it('outside the window sends only an approved utility template', async () => {
    const closed = async () => {
      const link = await queued();
      await q("UPDATE messages SET created_at=now()-interval '3 days' WHERE conversation_id=$1 AND sender_type='customer'", [link.conversation]);
      return link;
    };
    const none = await closed();
    expect(await run(none.reminderId)).toBe('no_template');
    expect((await remindersOf(none.id))[0]).toMatchObject({ status: 'blocked', reason: 'no_template' });
    await settings("reminder_template_name='pay_reminder', reminder_template_language='en'");
    const link = await closed();
    expect(await run(link.reminderId)).toBe('sent');
    expect(h.text).not.toHaveBeenCalled();
    expect(h.accepted[0]).toMatchObject({ templateName: 'pay_reminder', params: ['Asha', 'Consultation', expect.stringContaining('500'), link.url] });
  });

  it('records an unclear send for staff and never repeats it, and a refusal as failed', async () => {
    const link = await queued();
    h.text.mockRejectedValueOnce(new Error('socket hang up'));
    await expect(run(link.reminderId)).rejects.toThrow();
    expect(await run(link.reminderId, LAST)).not.toBe('sent');
    expect((await remindersOf(link.id))[0]).toMatchObject({ status: 'outcome_unknown' });
    expect(h.text).toHaveBeenCalledTimes(1);
    // The unclear send is listed for admins with its customer and chat; "Send again" sends once more.
    const item = (await listNeedsReview(asAdmin)).items.find((i) => i.contact?.id === link.contact)!;
    expect(item).toMatchObject({ conversation_id: link.conversation });
    await resolveNeedsReview(asAdmin, item.id, 'send_again');
    expect(await run(link.reminderId)).toBe('sent');
    expect(h.accepted).toHaveLength(1);

    const refused = await queued();
    h.text.mockRejectedValueOnce(new MetaApiError('refused', { httpStatus: 400, code: 131026 }));
    expect(await run(refused.reminderId)).toBe('provider_rejected');
    expect((await remindersOf(refused.id))[0].status).toBe('failed');
  });

  it('records an unclear reminder as sent after "It was sent", and the second one follows', async () => {
    const link = await queued();
    h.text.mockRejectedValueOnce(new Error('socket hang up'));
    await expect(run(link.reminderId)).rejects.toThrow();
    const [row] = await q('SELECT id::text AS id FROM outbound_intents WHERE idempotency_key=$1', [`${A}:${linkReminderIntentKey(link.id, 1)}`]);
    await resolveNeedsReview(asAdmin, row.id, 'was_sent');
    const job = (await jobsOf(link.reminderId)).find((j) => j.dedupe_key === `needs-review:${row.id}`);
    expect(await run(link.reminderId, { ...meta, jobId: job.id })).toBe('sent');
    expect((await remindersOf(link.id))[0]).toMatchObject({ status: 'sent', reason: null, sent_at: expect.any(Date) });
    expect(h.text).toHaveBeenCalledTimes(1);
    await q("UPDATE payment_link_reminders SET sent_at=now()-interval '25 hours' WHERE id=$1", [link.reminderId]);
    expect(await schedulePaymentReminders(A)).toBe(1);
    expect((await remindersOf(link.id))[1]).toMatchObject({ slot: 2, status: 'queued' });
  });

  it('never takes a slot of the weekly marketing limit, whether it is sent, stopped or unclear', async () => {
    vi.stubEnv('SEND_GUARD_ENABLED', 'true');
    await settings("reminder_template_name='pay_reminder', reminder_template_language='en'");
    await q('INSERT INTO send_guard_settings(account_id,weekly_marketing_limit) VALUES($1,1)', [A]);
    try {
      for (const error of [null, new BotRepliesPausedError(), new Error('socket hang up')]) {
        const link = await queued({ now: OPEN });
        await q('UPDATE messages SET created_at=$2 WHERE conversation_id=$1 AND sender_type=\'customer\'', [link.conversation, new Date(OPEN.getTime() - 3 * 86_400_000)]);
        if (error) h.template.mockRejectedValueOnce(error);
        const done = run(link.reminderId, meta, OPEN);
        await (error ? expect(done).rejects.toThrow() : expect(done).resolves.toBe('sent'));
      }
      expect(h.template).toHaveBeenCalledTimes(3);
      expect(await q('SELECT 1 FROM send_guard_ledger WHERE account_id=$1', [A])).toEqual([]);
    } finally {
      await q('DELETE FROM send_guard_settings WHERE account_id=$1', [A]);
    }
  });

  it('waits for quiet hours to end, unless the link ends first', async () => {
    vi.stubEnv('SEND_GUARD_ENABLED', 'true');
    const link = await queued({ now: NIGHT });
    expect(await run(link.reminderId, meta, NIGHT)).toBe('held_quiet_hours');
    expect((await remindersOf(link.id))[0]).toMatchObject({ status: 'queued', due_at: OPEN });
    expect(await jobsOf(link.reminderId)).toContainEqual({ id: expect.any(String), dedupe_key: `payrem:${link.id}:1:guard:${OPEN.getTime()}:${meta.jobId}`, run_at: OPEN });
    // A worker whose clock runs behind the database starts the wake-up a moment early: that job must be able to wait once more.
    const jobId = (await jobsOf(link.reminderId)).find((j) => j.dedupe_key.endsWith(meta.jobId)).id;
    expect(await run(link.reminderId, { ...meta, jobId }, new Date(OPEN.getTime() - 1000))).toBe('held_quiet_hours');
    expect((await jobsOf(link.reminderId)).map((j) => j.dedupe_key)).toContain(`payrem:${link.id}:1:guard:${OPEN.getTime()}:${jobId}`);
    expect(h.accepted).toEqual([]);
    expect(await run(link.reminderId, meta, OPEN)).toBe('sent');

    const ends = await queued({ now: NIGHT, over: { expires_at: new Date(OPEN.getTime() - HOUR) } });
    expect(await run(ends.reminderId, meta, NIGHT)).toBe('quiet_hours');
    expect((await remindersOf(ends.id))[0]).toMatchObject({ status: 'skipped', reason: 'quiet_hours' });

    vi.stubEnv('SEND_GUARD_ENABLED', '');
    const now = await queued({ now: NIGHT });
    expect(await run(now.reminderId, meta, NIGHT)).toBe('sent');
  });

  it('keeps every row inside its workspace, and lets only the worker write', async () => {
    const link = await queued();
    expect(await handleLinkReminderJob(B, { reminderId: link.reminderId }, meta)).toBe('missing');
    expect(await schedulePaymentReminders(B)).toBe(0);
    const read = (ctx: Parameters<typeof withTenant>[0]) => withTenant(ctx, (tx) => tx.$queryRaw<{ id: string }[]>`SELECT id FROM payment_link_reminders WHERE payment_link_id=${link.id}::uuid`);
    expect([(await read(asAgent)).length, (await read(asB)).length]).toEqual([1, 0]);
    await expect(withTenant(asAdmin, (tx) => tx.$executeRaw`UPDATE payment_link_reminders SET status='sent' WHERE id=${link.reminderId}::uuid`)).rejects.toThrow(/permission denied/);
    await expect(worker((tx) => tx.$executeRaw`INSERT INTO payment_link_reminders(account_id,payment_link_id,slot,due_at) VALUES(${B}::uuid,${link.id}::uuid,2,now())`)).rejects.toThrow();
  });

  it('saves the settings: categories checked, the clock started once, one audit row without texts', async () => {
    const reminders = { enabled: true, gap1_minutes: 60, gap2_minutes: null, template: { name: 'pay_reminder', language: 'en' } };
    await expect(savePaymentNudges(asAdmin, { reminders: { ...reminders, template: { name: 'pay_now', language: 'en' } } })).rejects.toMatchObject({ code: 'wrong_category' });
    await expect(savePaymentNudges(asAdmin, { reminders: { ...reminders, template: { name: 'missing', language: 'en' } } })).rejects.toMatchObject({ code: 'template_not_found' });
    const offer = { enabled: true, percent_bps: 500, valid_hours: 6, template: null };
    await expect(savePaymentNudges(asAdmin, { cod_prepaid: offer })).rejects.toMatchObject({ code: 'unavailable' });
    await expect(savePaymentNudges(asAgent, { reminders })).rejects.toThrow();
    const startedAt = async () => (await q('SELECT reminders_enabled_at FROM payment_nudge_settings WHERE account_id=$1', [A]))[0].reminders_enabled_at as Date;
    const before = await startedAt();
    expect(await savePaymentNudges(asAdmin, { reminders })).toMatchObject({ cod_prepaid_available: false, reminders_available: true, reminders, provider_connected: false });
    expect(await startedAt()).toEqual(before); // it was on already
    await savePaymentNudges(asAdmin, { reminders: { ...reminders, enabled: false } });
    await savePaymentNudges(asAdmin, { reminders });
    expect((await startedAt()).getTime()).toBeGreaterThan(Date.now() - 60_000);
    const audit = await q("SELECT metadata FROM audit_logs WHERE account_id=$1 AND action='payments.nudge_settings_updated'", [A]);
    expect(audit).toHaveLength(3);
    expect(JSON.stringify(audit)).not.toContain('pay_reminder');
    // A first save creates the row; another workspace starts with both off.
    expect(await getPaymentNudges(asB)).toMatchObject({ reminders: { enabled: false, gap1_minutes: 180, gap2_minutes: null }, cod_prepaid: { enabled: false, percent_bps: 500 } });
    expect(await savePaymentNudges(asB, { reminders: { ...reminders, template: null } })).toMatchObject({ reminders: { enabled: true, gap1_minutes: 60 } });
  });
});
