import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Meta is stubbed: a send resolves with a fresh wamid unless its phone is in `failing`,
// which Meta refuses (4xx), so nothing goes out for it.
const meta = vi.hoisted(() => ({ calls: [] as string[], failing: new Set<string>() }));
vi.mock('@/lib/whatsapp/meta-api', async (original) => {
  const actual = await original<typeof import('@/lib/whatsapp/meta-api')>();
  return {
    ...actual,
    sendTemplateMessage: vi.fn(async ({ to }: { to: string }) => {
      meta.calls.push(to);
      if (meta.failing.has(to.replace(/^\+/, ''))) throw new actual.MetaApiError('(#131026) Message undeliverable', { code: 131026, httpStatus: 400 });
      return { messageId: `wamid.inbox.${crypto.randomUUID()}` };
    }),
  };
});
// The thread record can be made to fail, to prove it never fails the recipient.
const record = vi.hoisted(() => ({ fail: false }));
vi.mock('./thread-message', async (original) => {
  const actual = await original<typeof import('./thread-message')>();
  return {
    ...actual,
    recordBroadcastThreadMessage: vi.fn(async (input: Parameters<typeof actual.recordBroadcastThreadMessage>[0]) => {
      if (record.fail) throw new Error('simulated record failure');
      return actual.recordBroadcastThreadMessage(input);
    }),
  };
});
vi.mock('@/lib/webhooks/deliver', () => ({ dispatchWebhookEvent: vi.fn(async () => {}) }));

import { templateDaily } from '@/lib/analytics/queries';
import { parseRange } from '@/lib/analytics/range';
import { createAdminClient } from '@/lib/data/admin';
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { encrypt } from '@/lib/whatsapp/encryption';
import { createBroadcast, deliverBroadcast } from '@/lib/whatsapp/broadcast-core';
import { planBroadcastResume } from '@/lib/whatsapp/broadcast-resume';
import { processWebhook } from '@/lib/whatsapp/process-webhook';
import { reconcileBroadcastRecipients } from './reconcile';
import { prepareFailedRetry } from './schedule';

// Real database through the constrained worker role; the owner client only seeds and reads back.
const ownerUrl = process.env.TEST_DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const accountA = randomUUID(), accountB = randomUUID(), userA = randomUUID(), userB = randomUUID();
// Meta ids are globally unique: per-run values so reruns never collide.
const seed = String(Date.now()).slice(-7);
const phoneNumberIdA = `91${seed}`, phoneNumberIdB = `92${seed}`;
let phoneSeq = 0;
const nextPhone = () => `44${seed}${String(phoneSeq++).padStart(2, "0")}`;
let owner: pg.Client;
let configA = '';

const dbA = () => createAdminClient({ accountId: accountA, role: 'owner' });
const inbound = (phoneNumberId: string, from: string, metaId: string, text: string) => ({
  entry: [{ id: 'entry', changes: [{ field: 'messages', value: {
    messaging_product: 'whatsapp',
    metadata: { display_phone_number: '1555', phone_number_id: phoneNumberId },
    contacts: [{ profile: { name: 'Inbox test' }, wa_id: from }],
    messages: [{ id: metaId, from, timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body: text } }],
  } }] }],
});
const statusUpdate = (phoneNumberId: string, wamid: string, status: string) => ({
  entry: [{ id: 'entry', changes: [{ field: 'messages', value: {
    messaging_product: 'whatsapp',
    metadata: { display_phone_number: '1555', phone_number_id: phoneNumberId },
    statuses: [{ id: wamid, status, timestamp: String(Math.floor(Date.now() / 1000)), recipient_id: '15550000000' }],
  } }] }],
});

/** Creates a campaign and runs one dispatch pass over it, as the broadcast.dispatch job does. */
async function broadcast(phones: string[], name = `Launch ${randomUUID().slice(0, 6)}`, templateName = 'inbox_promo') {
  const { broadcastId } = await createBroadcast(dbA(), accountA, userA, {
    name, templateName, recipients: phones.map((p) => ({ to: `+${p}`, params: ['Jane'] })),
  });
  const { plan } = await planBroadcastResume(dbA(), accountA, broadcastId, 'pending');
  const pass = () => deliverBroadcast(dbA(), plan, { accountId: accountA, assertLease: () => {}, attemptId: randomUUID(), retryRejected: true });
  await pass();
  return { broadcastId, name, pass };
}
const threadsOf = async (phone: string) => (await owner.query(
  `SELECT v.id::text, v.status, v.unread_count, v.last_message_text, v.whatsapp_config_id::text FROM conversations v
     JOIN contacts c ON c.id=v.contact_id WHERE v.account_id=$1 AND c.phone LIKE '%' || $2 ORDER BY v.created_at`,
  [accountA, phone])).rows as { id: string; status: string; unread_count: number; last_message_text: string | null; whatsapp_config_id: string }[];
const messagesIn = async (conversationId: string) => (await owner.query(
  `SELECT sender_type, content_type, content_text, template_name, message_id, status, interactive_payload
     FROM messages WHERE conversation_id=$1 ORDER BY created_at, id`, [conversationId])).rows;
/** Sums of the template report for the last days; the range ends now, so it is built per call. */
async function templateReport(templateName: string) {
  const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
  const range = parseRange({ from: day(-2), to: day(0) }, 'UTC');
  const rows = await withTenant({ accountId: accountA, role: 'owner' }, (tx) => templateDaily(tx, accountA, range, templateName), getWorkerPrisma());
  const sum = (key: 'sent' | 'delivered' | 'read' | 'replied' | 'failed') => rows.reduce((n, row) => n + row[key], 0);
  return { sent: sum('sent'), delivered: sum('delivered'), read: sum('read'), replied: sum('replied'), failed: sum('failed') };
}
const recipientsOf = async (broadcastId: string) => (await owner.query(
  'SELECT status, whatsapp_message_id FROM broadcast_recipients WHERE broadcast_id=$1', [broadcastId])).rows;

describe.skipIf(!ownerUrl || !workerUrl)('broadcast sends in the Inbox thread on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await owner.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const role = await getWorkerPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (role[0].role !== 'bodhinox_worker') throw new Error('Requires constrained test worker credentials');
    await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Broadcast inbox', 'test-only-hash' FROM unnest($1::uuid[]) x", [[userA, userB]]);
    await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Broadcast inbox A',$2),($3,'Broadcast inbox B',$4)", [accountA, userA, accountB, userB]);
    await owner.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($3,$4,'owner')", [accountA, userA, accountB, userB]);
    configA = (await owner.query(`INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,access_token,status)
      VALUES($1,$2,$3,$4,'connected') RETURNING id::text`, [accountA, userA, phoneNumberIdA, encrypt('test-only-token')])).rows[0].id;
    await owner.query(`INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,access_token,status) VALUES($1,$2,$3,$4,'connected')`,
      [accountB, userB, phoneNumberIdB, encrypt('test-only-token')]);
    await owner.query(`INSERT INTO message_templates(account_id,user_id,name,language,body_text,status) VALUES($1,$2,'inbox_promo','en_US','Hello {{1}}, see our new range','APPROVED')`,
      [accountA, userA]);
  });
  afterAll(async () => {
    if (owner) {
      await owner.query('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[accountA, accountB]]);
      await owner.query('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[accountA, accountB]]);
      await owner.query('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[userA, userB]]);
      await owner.end();
    }
    await disconnectDatabases();
  });
  beforeEach(() => { meta.calls.length = 0; meta.failing.clear(); record.fail = false; });

  it('records a sent template once in the contact\'s open thread, leaving status and unread alone; status webhooks update it', async () => {
    const phone = nextPhone();
    await processWebhook(inbound(phoneNumberIdA, phone, `wamid.in.${randomUUID()}`, 'hi'));
    const [before] = await threadsOf(phone);
    expect(before).toMatchObject({ status: 'open', unread_count: 1, whatsapp_config_id: configA });

    const { broadcastId, name } = await broadcast([phone]);
    const threads = await threadsOf(phone);
    expect(threads).toHaveLength(1);
    expect(threads[0]).toMatchObject({ id: before.id, status: 'open', unread_count: 1, last_message_text: 'Hello Jane, see our new range' });
    const [recipient] = await recipientsOf(broadcastId);
    const sent = (await messagesIn(before.id)).filter((m) => m.sender_type === 'bot');
    expect(sent).toEqual([{
      sender_type: 'bot', content_type: 'template', content_text: 'Hello Jane, see our new range', template_name: 'inbox_promo',
      message_id: recipient.whatsapp_message_id, status: 'sent', interactive_payload: { broadcast_id: broadcastId, broadcast_name: name },
    }]);

    // The delivered/read webhooks find the bubble by its Meta message id.
    await processWebhook(statusUpdate(phoneNumberIdA, recipient.whatsapp_message_id, 'delivered'));
    expect((await messagesIn(before.id)).find((m) => m.sender_type === 'bot')?.status).toBe('delivered');
  });

  it('gives a contact with no thread a closed one, which their reply reuses and reopens', async () => {
    const phone = nextPhone();
    await broadcast([phone]);
    const [thread, ...extra] = await threadsOf(phone);
    expect(extra).toHaveLength(0);
    expect(thread).toMatchObject({ status: 'closed', unread_count: 0, whatsapp_config_id: configA });
    expect(await messagesIn(thread.id)).toHaveLength(1);

    // A second campaign to the closed thread keeps it closed and unread-free.
    await broadcast([phone]);
    expect((await threadsOf(phone))[0]).toMatchObject({ id: thread.id, status: 'closed', unread_count: 0 });

    await processWebhook(inbound(phoneNumberIdA, phone, `wamid.in.${randomUUID()}`, 'See products'));
    const after = await threadsOf(phone);
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ id: thread.id, status: 'open', unread_count: 1 });
    // Inbound rows take Meta's whole-second timestamp, so order within this test's second is not asserted.
    expect((await messagesIn(thread.id)).map((m) => m.sender_type).sort()).toEqual(['bot', 'bot', 'customer']);
  });

  it('a retried pass over the same plan neither re-sends nor adds a second bubble', async () => {
    const phone = nextPhone();
    const { pass } = await broadcast([phone]);
    expect(meta.calls).toHaveLength(1);
    await pass();
    expect(meta.calls).toHaveLength(1);
    const [thread] = await threadsOf(phone);
    expect(await messagesIn(thread.id)).toHaveLength(1);
  });

  it('a send Meta refused records nothing and creates no thread', async () => {
    const phone = nextPhone();
    meta.failing.add(phone);
    const { broadcastId } = await broadcast([phone]);
    expect((await recipientsOf(broadcastId))[0].status).toBe('failed');
    expect(await threadsOf(phone)).toHaveLength(0);
  });

  it('a failed record leaves the recipient sent and the send done once', async () => {
    const phone = nextPhone();
    record.fail = true;
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const { broadcastId } = await broadcast([phone]);
      const [recipient] = await recipientsOf(broadcastId);
      expect(recipient.status).toBe('sent');
      expect(recipient.whatsapp_message_id).toMatch(/^wamid\.inbox\./);
      expect(meta.calls).toHaveLength(1);
      // Only a count is logged: no ids, phones or content.
      expect(errors).toHaveBeenCalledWith('[broadcast-core] sent messages not recorded in the inbox', { count: 1 });
    } finally { errors.mockRestore(); }
  });

  it('the template report counts each campaign message once: from the recipient, or from the chat without one', async () => {
    const templateName = 'report_once';
    await owner.query(`INSERT INTO message_templates(account_id,user_id,name,language,body_text,status) VALUES($1,$2,$3,'en_US','Hello {{1}}','APPROVED')`,
      [accountA, userA, templateName]);
    const report = () => templateReport(templateName);
    const [reader, silent, refused] = [nextPhone(), nextPhone(), nextPhone()];
    const { broadcastId } = await broadcast([reader, silent, refused], undefined, templateName);
    // A minute ago: the reply below carries Meta's whole-second time and must be later than the send.
    await owner.query("UPDATE broadcast_recipients SET sent_at=sent_at - interval '1 minute' WHERE broadcast_id=$1", [broadcastId]);
    await owner.query("UPDATE messages SET created_at=created_at - interval '1 minute' WHERE account_id=$1 AND template_name=$2", [accountA, templateName]);
    const wamid = async (phone: string) => (await messagesIn((await threadsOf(phone))[0].id))[0].message_id as string;
    await processWebhook(statusUpdate(phoneNumberIdA, await wamid(reader), 'read'));
    await processWebhook(statusUpdate(phoneNumberIdA, await wamid(refused), 'failed'));
    await processWebhook(inbound(phoneNumberIdA, reader, `wamid.in.${randomUUID()}`, 'yes please'));
    const once = { sent: 3, delivered: 1, read: 1, replied: 1, failed: 1 };
    expect(await report()).toEqual(once);

    // "Retry failed" clears the recipient's Meta id; until it is sent again, that is still one message.
    expect(await prepareFailedRetry(accountA, broadcastId, randomUUID())).toBe(1);
    expect(await report()).toEqual(once);
    const { plan } = await planBroadcastResume(dbA(), accountA, broadcastId, 'failed');
    await deliverBroadcast(dbA(), plan, { accountId: accountA, assertLease: () => {}, attemptId: randomUUID(), retryRejected: true });
    expect(await messagesIn((await threadsOf(refused))[0].id)).toHaveLength(2);
    // Sent again: a second message at Meta, beside the first one that failed.
    expect(await report()).toEqual({ ...once, sent: 4 });

    // Deleted in the WhatsApp Business app: the bubble loses its campaign link and keeps its Meta id.
    const [readerThread] = await threadsOf(reader);
    await owner.query("UPDATE messages SET interactive_payload=NULL WHERE conversation_id=$1 AND sender_type='bot'", [readerThread.id]);
    expect(await report()).toEqual({ ...once, sent: 4 });

    // The same template sent from the inbox in the same chat is its own message, whatever its payload says.
    await owner.query(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,template_name,status,message_id,interactive_payload)
      VALUES($1,$2,'agent','template',$3,'sent',$4,'{"broadcast_id":"not-a-campaign"}')`, [accountA, readerThread.id, templateName, `wamid.own.${randomUUID()}`]);
    expect(await report()).toEqual({ ...once, sent: 5 });

    // A recipient the report cannot count (the pass stopped before saving it), then none at all: the chat counts.
    const silentRow = "broadcast_id=$1 AND contact_id=(SELECT contact_id FROM conversations WHERE id=$2)";
    const [silentThread] = await threadsOf(silent);
    await owner.query(`UPDATE broadcast_recipients SET status='pending', sent_at=NULL, whatsapp_message_id=NULL WHERE ${silentRow}`, [broadcastId, silentThread.id]);
    expect(await report()).toEqual({ ...once, sent: 5 });
    await owner.query(`DELETE FROM broadcast_recipients WHERE ${silentRow}`, [broadcastId, silentThread.id]);
    expect(await report()).toEqual({ ...once, sent: 5 });

    // Campaign deleted: the chats give the same numbers.
    await owner.query('DELETE FROM broadcasts WHERE id=$1', [broadcastId]);
    expect(await report()).toEqual({ ...once, sent: 5 });
  });

  it('the template report keeps every failed try of a message sent again, and counts an unclear send once', async () => {
    const templateName = 'report_retries';
    await owner.query(`INSERT INTO message_templates(account_id,user_id,name,language,body_text,status) VALUES($1,$2,$3,'en_US','Hello {{1}}','APPROVED')`,
      [accountA, userA, templateName]);
    const counts = async () => { const { sent, failed } = await templateReport(templateName); return { sent, failed }; };
    const campaign = (phones: string[]) => broadcast(phones, undefined, templateName).then((b) => b.broadcastId);
    /** Meta reports the campaign's newest messages failed, as a late status does. */
    const fail = async (id: string) => {
      for (const r of await recipientsOf(id)) await processWebhook(statusUpdate(phoneNumberIdA, r.whatsapp_message_id, 'failed'));
    };
    const clear = (id: string) => prepareFailedRetry(accountA, id, randomUUID());
    const resend = async (id: string) => {
      const { plan } = await planBroadcastResume(dbA(), accountA, id, 'failed');
      await deliverBroadcast(dbA(), plan, { accountId: accountA, assertLease: () => {}, attemptId: randomUUID(), retryRejected: true });
    };
    /** The send ended without a clear answer (broadcast-core), then staff answer it on the campaign page. */
    const unclear = async (id: string) => {
      await owner.query("UPDATE broadcast_recipients SET status='failed', outcome_uncertain_at=now() WHERE broadcast_id=$1", [id]);
    };
    const staff = async (id: string, resolution: 'sent' | 'not_sent') => {
      const { rows } = await owner.query('SELECT id::text FROM broadcast_recipients WHERE broadcast_id=$1', [id]);
      const done = await withTenant({ accountId: accountA, userId: userA, role: 'owner' }, (tx) => reconcileBroadcastRecipients(tx,
        { accountId: accountA, userId: userA, broadcastId: id, recipientIds: rows.map((r) => r.id), resolution }), getWorkerPrisma());
      expect(done.resolved).toBe(rows.length);
    };
    const remove = async (id: string) => {
      await owner.query('DELETE FROM messages WHERE account_id=$1 AND template_name=$2', [accountA, templateName]);
      await owner.query('DELETE FROM broadcasts WHERE id=$1', [id]);
    };

    // Failed twice, and "Retry failed" pressed again.
    const phone = nextPhone();
    const twice = await campaign([phone]);
    await fail(twice);
    await clear(twice);
    await resend(twice);
    await fail(twice);
    expect(await counts()).toEqual({ sent: 2, failed: 2 });
    expect(await clear(twice)).toBe(1);
    expect(await counts()).toEqual({ sent: 2, failed: 2 });
    // Meta refuses the third try at once: nothing went out.
    meta.failing.add(phone);
    await resend(twice);
    expect(meta.calls).toHaveLength(3);
    expect(await counts()).toEqual({ sent: 2, failed: 2 });
    await remove(twice);

    // Failed once, then an unclear retry.
    for (const [resolution, expected] of [['sent', { sent: 2, failed: 1 }], ['not_sent', { sent: 1, failed: 1 }]] as const) {
      const id = await campaign([nextPhone()]);
      await fail(id);
      await clear(id);
      await unclear(id);
      expect(await counts()).toEqual({ sent: 1, failed: 1 });
      await staff(id, resolution);
      expect(await counts()).toEqual(expected);
      await remove(id);
    }

    // The retry went out, and the pass stopped before saving it on the recipient.
    const stopped = await campaign([nextPhone()]);
    await fail(stopped);
    await clear(stopped);
    await resend(stopped);
    await owner.query("UPDATE broadcast_recipients SET status='failed', whatsapp_message_id=NULL WHERE broadcast_id=$1", [stopped]);
    expect(await counts()).toEqual({ sent: 2, failed: 1 });
    // Staff mark it as sent: the recipient now stands for the retry's message in the chat.
    await unclear(stopped);
    await staff(stopped, 'sent');
    expect(await counts()).toEqual({ sent: 2, failed: 1 });
    await remove(stopped);
    // The same on the first try, before the recipient had a sending time.
    const early = await campaign([nextPhone()]);
    await owner.query("UPDATE broadcast_recipients SET status='pending', sent_at=NULL, whatsapp_message_id=NULL WHERE broadcast_id=$1", [early]);
    expect(await counts()).toEqual({ sent: 1, failed: 0 });
    await unclear(early);
    expect(await counts()).toEqual({ sent: 1, failed: 0 });
    await staff(early, 'sent');
    expect(await counts()).toEqual({ sent: 1, failed: 0 });
    await remove(early);

    // The first send unclear, marked as sent hours later: no message in the chat, one count.
    const late = await campaign([nextPhone()]);
    await owner.query('DELETE FROM messages WHERE account_id=$1 AND template_name=$2', [accountA, templateName]);
    await owner.query("UPDATE broadcast_recipients SET sent_at=NULL, whatsapp_message_id=NULL, status='failed', outcome_uncertain_at=now() - interval '5 hours' WHERE broadcast_id=$1", [late]);
    expect(await counts()).toEqual({ sent: 0, failed: 0 });
    await staff(late, 'sent');
    expect(await counts()).toEqual({ sent: 1, failed: 0 });
    await remove(late);

    // A CSV that names a person twice: the other row's newer message says nothing about the failed one.
    const both = await campaign([nextPhone()]);
    await owner.query(`WITH r AS (INSERT INTO broadcast_recipients(account_id,broadcast_id,contact_id,status,sent_at,whatsapp_message_id)
        SELECT account_id, broadcast_id, contact_id, 'sent', now(), $2 FROM broadcast_recipients WHERE broadcast_id=$1 RETURNING account_id)
      INSERT INTO messages(account_id,conversation_id,sender_type,content_type,template_name,status,message_id,interactive_payload)
        SELECT m.account_id, m.conversation_id, 'bot', 'template', m.template_name, 'sent', $2, m.interactive_payload
        FROM messages m WHERE m.interactive_payload->>'broadcast_id'=$1::text`, [both, `wamid.second.${randomUUID()}`]);
    const older = (await owner.query("SELECT message_id FROM messages WHERE interactive_payload->>'broadcast_id'=$1 ORDER BY created_at LIMIT 1", [both])).rows[0].message_id;
    await processWebhook(statusUpdate(phoneNumberIdA, older, 'failed'));
    await clear(both);
    expect(await counts()).toEqual({ sent: 2, failed: 1 });
    // One row delivered, the other marked as sent without a Meta id: each stands for its own message.
    const setRow = (messageId: string | null, set: string) => owner.query(`UPDATE broadcast_recipients SET ${set}
      WHERE broadcast_id=$1 AND whatsapp_message_id IS NOT DISTINCT FROM $2`, [both, messageId]);
    const linked = (await recipientsOf(both)).find((r) => r.whatsapp_message_id)!.whatsapp_message_id as string;
    await owner.query("UPDATE messages SET status='sent' WHERE interactive_payload->>'broadcast_id'=$1", [both]);
    await setRow(null, "status='sent'");
    await setRow(linked, "status='delivered', delivered_at=now()");
    expect(await counts()).toEqual({ sent: 2, failed: 0 });
    // The other row's pass stopped before saving it: its message still counts, from the chat.
    await setRow(linked, "status='pending', sent_at=NULL, delivered_at=NULL, whatsapp_message_id=NULL");
    expect(await counts()).toEqual({ sent: 2, failed: 0 });
    await owner.query("UPDATE broadcast_recipients SET whatsapp_message_id=$2, sent_at=now() WHERE broadcast_id=$1 AND sent_at IS NULL", [both, linked]);
    // The other row's message failed too and still has its recipient.
    await owner.query("UPDATE messages SET status='failed' WHERE interactive_payload->>'broadcast_id'=$1", [both]);
    await owner.query("UPDATE broadcast_recipients SET status='failed' WHERE broadcast_id=$1", [both]);
    expect(await counts()).toEqual({ sent: 2, failed: 2 });
    // Both rows cleared: still two messages.
    await owner.query("UPDATE broadcast_recipients SET status='failed', whatsapp_message_id=NULL WHERE broadcast_id=$1", [both]);
    expect(await counts()).toEqual({ sent: 2, failed: 2 });
  });

  it('another workspace never sees the broadcast messages', async () => {
    const phone = nextPhone();
    const { broadcastId } = await broadcast([phone]);
    const [thread] = await threadsOf(phone);
    const asB = await withTenant({ accountId: accountB, role: 'owner' }, (tx) => tx.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM messages WHERE interactive_payload->>'broadcast_id'=${broadcastId}`, getWorkerPrisma());
    expect(asB[0].n).toBe(0);
    const viaClient = await createAdminClient({ accountId: accountB, role: 'owner' }).from('messages').select('id').eq('conversation_id', thread.id);
    expect(viaClient.data ?? []).toHaveLength(0);
    const asA = await withTenant({ accountId: accountA, role: 'owner' }, (tx) => tx.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM messages WHERE interactive_payload->>'broadcast_id'=${broadcastId}`, getWorkerPrisma());
    expect(asA[0].n).toBe(1);
  });
});
